//! What `#[tauri::command(root = "crate")]` uses in place of `::tauri`: the same arguments and replies, but one
//! task type for all commands. A release build of Tauri compiles a tokio task for each command, which made up
//! 3 MB of the Windows program. A command without the attribute does not compile, as its `Invoke` is another type.

use std::{future::Future, pin::Pin};
use tauri::ipc::{InvokeError, InvokeMessage, InvokeResolver, InvokeResponseBody};
use tauri::utils::acl::resolved::ResolvedCommand;
pub use tauri::ipc::{CommandArg, CommandItem};

type Reply = Result<InvokeResponseBody, InvokeError>;

pub struct Invoke {
    pub message: InvokeMessage,
    pub resolver: Resolver,
    pub acl: Option<Vec<ResolvedCommand>>,
}

impl From<tauri::ipc::Invoke> for Invoke {
    fn from(invoke: tauri::ipc::Invoke) -> Self {
        Self { message: invoke.message, resolver: Resolver(invoke.resolver), acl: invoke.acl }
    }
}

pub struct Resolver(InvokeResolver);

impl Resolver {
    pub fn respond_async_serialized(self, reply: impl Future<Output = Reply> + Send + 'static) {
        self.respond_boxed(Box::pin(reply));
    }

    fn respond_boxed(self, reply: Pin<Box<dyn Future<Output = Reply> + Send>>) {
        self.0.respond_async_serialized(reply);
    }

    pub fn invoke_error(self, error: InvokeError) {
        self.0.invoke_error(error);
    }
}

/// The names that the generated code imports. `ResultKind` hides the one of Tauri, whose blocking replies need its own resolver.
pub mod private {
    use super::Resolver;
    use tauri::ipc::{InvokeError, IpcResponse};
    pub use tauri::ipc::private::*;

    pub struct BlockingTag;

    pub trait ResultKind {
        fn blocking_kind(&self) -> BlockingTag {
            BlockingTag
        }

        fn async_kind(&self) -> ResultTag {
            ResultTag
        }
    }

    impl<T: IpcResponse, E: Into<InvokeError>> ResultKind for Result<T, E> {}

    impl BlockingTag {
        pub fn block<T: IpcResponse, E: Into<InvokeError>>(self, value: Result<T, E>, resolver: Resolver) {
            resolver.0.respond(value.map_err(Into::into));
        }
    }
}
