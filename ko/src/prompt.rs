use std::io::{self, Read};
use std::path::PathBuf;
use std::process::ExitCode;

use ko_client::api::ReplyError;
use ko_client::prompt;
use ko_wire::api::DropName;
use ko_wire::ids::MessageId;
use ko_wire::protocol::{
    ErrorKind, PromptImage, PromptImages, PromptTarget, PromptTopic, SendPrompt, Text,
};

use crate::{Target, complain, fail};

pub(crate) fn prompt(
    server: Option<PathBuf>,
    target: Option<PromptTarget>,
    topic: Option<PromptTopic>,
    files: Vec<PathBuf>,
) -> ExitCode {
    let mut text = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut text) {
        return fail("prompt", error);
    }
    let text = text.strip_suffix('\n').unwrap_or(&text).to_owned();
    if text.is_empty() && files.is_empty() {
        complain("no prompt given");
        return ExitCode::from(1);
    }
    let images = match images(&files) {
        Ok(images) => images,
        Err(error) => return fail("prompt", error),
    };
    let Target { dir, caller } = crate::target(server);
    let Some(caller) = caller else {
        return fail("prompt", "pane \"\" not found");
    };
    let id = match MessageId::mint() {
        Ok(id) => id,
        Err(error) => return fail("prompt", error),
    };
    let request = SendPrompt {
        from: caller.pane,
        id,
        target,
        text,
        topic,
        images,
    };
    let Err(failure) = prompt::send(&dir, Some(caller), &request) else {
        return ExitCode::SUCCESS;
    };
    let exit = match &failure {
        ReplyError::Refused(error) if error.kind == ErrorKind::NoAgent => 4,
        ReplyError::Refused(error) if error.kind == ErrorKind::MultipleAgents => 5,
        _ => 1,
    };
    let older = !request.images.is_empty()
        && matches!(&failure, ReplyError::Refused(error) if error.kind == ErrorKind::Missing);
    if older {
        fail(
            "prompt",
            "the running ko server is older and takes no images",
        );
    } else {
        fail("prompt", ko_client::api::describe(&dir, failure));
    }
    ExitCode::from(exit)
}

fn images(files: &[PathBuf]) -> Result<PromptImages, String> {
    files
        .iter()
        .map(|file| {
            let failed = |error: io::Error| format!("{}: {error}", file.display());
            let found = std::fs::metadata(file).map_err(failed)?;
            if !found.is_file() {
                return Err(format!("{} is not a regular file", file.display()));
            }
            if found.len() > PromptImages::MAX_BYTES as u64 {
                return Err(format!(
                    "{} is {} bytes; the limit is {} bytes",
                    file.display(),
                    found.len(),
                    PromptImages::MAX_BYTES
                ));
            }
            let data = std::fs::read(file).map_err(failed)?;
            let name = file
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| DropName::try_from(name.to_owned()).ok());
            Ok(PromptImage {
                name,
                data: Text(data),
            })
        })
        .collect::<Result<Vec<_>, String>>()?
        .try_into()
}
