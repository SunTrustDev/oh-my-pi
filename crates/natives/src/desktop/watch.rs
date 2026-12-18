//! A change counter, not a proof of freshness. Some UIA providers omit events.
//! Keep the hook local to one process and never retain its window contents.
use std::sync::{
	Arc,
	atomic::{AtomicU32, Ordering},
};

use napi::{Error, Result};
use napi_derive::napi;

#[napi]
pub struct DesktopWindowWatch {
	generation: Arc<AtomicU32>,
	#[cfg(windows)]
	monitor:    Option<win::Monitor>,
}

#[napi]
impl DesktopWindowWatch {
	#[napi(constructor)]
	pub fn new(pid: u32) -> Result<Self> {
		if pid == 0 {
			return Err(Error::from_reason("Window watch requires a process id"));
		}
		#[cfg(windows)]
		{
			let generation = Arc::new(AtomicU32::new(0));
			let monitor = Some(win::Monitor::start(pid, generation.clone())?);
			Ok(Self { generation, monitor })
		}
		#[cfg(not(windows))]
		Err(Error::from_reason("Window watch requires Windows"))
	}

	#[napi(getter)]
	pub fn generation(&self) -> u32 {
		self.generation.load(Ordering::Acquire)
	}

	#[napi]
	pub fn close(&mut self) {
		#[cfg(windows)]
		self.monitor.take();
	}
}

/// A background capture can look correct behind another window, yet controls
/// that hit-test on mouse-up will ignore a posted click. Use the same physical
/// coordinates as the Win32 background input backend.
#[cfg(windows)]
pub(super) fn owns_point(window: &str, x: f64, y: f64) -> bool {
	use windows_sys::Win32::{
		Foundation::POINT,
		UI::WindowsAndMessaging::{GA_ROOT, GetAncestor, WindowFromPhysicalPoint},
	};
	let point = POINT { x: x.round() as i32, y: y.round() as i32 };
	// SAFETY: both calls take values; the returned HWNDs are opaque.
	let root = unsafe { GetAncestor(WindowFromPhysicalPoint(point), GA_ROOT) };
	!root.is_null() && window.parse::<usize>() == Ok(root.expose_provenance())
}

#[cfg(windows)]
mod win {
	use std::{cell::OnceCell, ptr::null_mut, thread};

	use windows_sys::Win32::{
		Foundation::HWND,
		System::Threading::GetCurrentThreadId,
		UI::{
			Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent},
			WindowsAndMessaging::{
				EVENT_OBJECT_CONTENTSCROLLED, EVENT_OBJECT_CREATE, GetMessageW, MSG, PM_NOREMOVE,
				PeekMessageW, PostThreadMessageW, WINEVENT_OUTOFCONTEXT, WM_QUIT,
			},
		},
	};

	use super::*;

	thread_local! { static COUNTER: OnceCell<Arc<AtomicU32>> = const { OnceCell::new() }; }

	unsafe extern "system" fn changed(
		_: HWINEVENTHOOK,
		_: u32,
		_: HWND,
		_: i32,
		_: i32,
		_: u32,
		_: u32,
	) {
		COUNTER.with(|slot| {
			if let Some(counter) = slot.get() {
				counter.fetch_add(1, Ordering::Release);
			}
		});
	}

	pub(super) struct Monitor {
		id:     u32,
		worker: Option<thread::JoinHandle<()>>,
	}

	impl Monitor {
		pub(super) fn start(pid: u32, counter: Arc<AtomicU32>) -> Result<Self> {
			let (ready, receive) = flume::bounded(1);
			let worker = thread::Builder::new()
				.name("desktop-changes".into())
				.spawn(move || {
					COUNTER.with(|slot| {
						let _ = slot.set(counter);
					});
					// SAFETY: out-of-context callbacks run on this message-pump
					// thread. The function is static and the hook is removed before
					// thread exit.
					unsafe {
						let mut msg: MSG = std::mem::zeroed();
						PeekMessageW(&raw mut msg, null_mut(), 0, 0, PM_NOREMOVE);
						let hook = SetWinEventHook(
							EVENT_OBJECT_CREATE,
							EVENT_OBJECT_CONTENTSCROLLED,
							null_mut(),
							Some(changed),
							pid,
							0,
							WINEVENT_OUTOFCONTEXT,
						);
						if hook.is_null() {
							return;
						}
						if ready.send(GetCurrentThreadId()).is_ok() {
							while GetMessageW(&raw mut msg, null_mut(), 0, 0) > 0 {}
						}
						UnhookWinEvent(hook);
					}
				})
				.map_err(|e| Error::from_reason(e.to_string()))?;
			let id = receive
				.recv()
				.map_err(|_| Error::from_reason("Cannot start window change monitor"))?;
			Ok(Self { id, worker: Some(worker) })
		}
	}

	impl Drop for Monitor {
		fn drop(&mut self) {
			// SAFETY: this is our dedicated message thread, never the
			// application's.
			if unsafe { PostThreadMessageW(self.id, WM_QUIT, 0, 0) } != 0
				&& let Some(worker) = self.worker.take()
			{
				let _ = worker.join();
			}
		}
	}
}
