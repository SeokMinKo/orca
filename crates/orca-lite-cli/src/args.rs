//! Flags of one command. Each command names the flags it takes, so a typo is an error and not ignored.

use serde_json::{json, Map, Value};
use std::io::Read;

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Text,
    /// Text, or `--<flag>-stdin` to read it from standard input.
    TextOrStdin,
    Whole,
    Number,
    /// No value: present means true.
    Switch,
}

/// Flag name without the dashes, name of the parameter it sets, and what it takes.
pub type Flag = (&'static str, &'static str, Kind);

#[derive(Debug, Default, PartialEq)]
pub struct Args {
    /// The flags by parameter name.
    pub params: Map<String, Value>,
    pub words: Vec<String>,
    /// Everything after `--`.
    pub rest: Vec<String>,
}

impl Args {
    pub fn text(&self, name: &str) -> Option<&str> {
        self.params.get(name).and_then(Value::as_str)
    }

    /// The only word a command takes, if it was given.
    pub fn word(&self) -> Result<Option<&str>, String> {
        match self.words.as_slice() {
            [] => Ok(None),
            [word] => Ok(Some(word)),
            [_, extra, ..] => Err(format!("unexpected argument: {extra}")),
        }
    }
}

pub fn parse(args: &[String], flags: &[Flag], stdin: &mut dyn Read) -> Result<Args, String> {
    let mut parsed = Args::default();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            parsed.rest = args.cloned().collect();
            break;
        }
        let Some(name) = arg.strip_prefix("--") else {
            parsed.words.push(arg.clone());
            continue;
        };
        let (name, inline) = match name.split_once('=') {
            Some((name, value)) => (name, Some(value.to_string())),
            None => (name, None),
        };
        // Output is always JSON; scripts written for the original command line pass this.
        if name == "json" && inline.is_none() {
            continue;
        }
        let from_stdin = name.strip_suffix("-stdin");
        let known = flags.iter().find(|(flag, _, kind)| {
            *flag == name || (*kind == Kind::TextOrStdin && Some(*flag) == from_stdin)
        });
        let Some(&(flag, param, kind)) = known else { return Err(format!("unknown flag: --{name}")) };
        let value = if kind == Kind::Switch || flag != name {
            if inline.is_some() {
                return Err(format!("--{name} takes no value"));
            }
            if kind == Kind::Switch {
                Value::Bool(true)
            } else {
                let mut text = String::new();
                stdin.read_to_string(&mut text).map_err(|e| format!("--{name}: {e}"))?;
                Value::String(text)
            }
        } else {
            let text = inline.or_else(|| args.next().cloned()).ok_or_else(|| format!("--{name} needs a value"))?;
            match kind {
                Kind::Whole => json!(text.parse::<u32>().map_err(|_| format!("--{name} needs a whole number"))?),
                Kind::Number => match text.parse::<f64>() {
                    Ok(number) if number.is_finite() => json!(number),
                    _ => return Err(format!("--{name} needs a number")),
                },
                _ => Value::String(text),
            }
        };
        if parsed.params.insert(param.into(), value).is_some() {
            return Err(format!("--{name} was given twice"));
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FLAGS: [Flag; 4] = [
        ("app", "app", Kind::Text),
        ("window-id", "windowId", Kind::Whole),
        ("x", "x", Kind::Number),
        ("text", "text", Kind::TextOrStdin),
    ];

    fn run(line: &str) -> Result<Args, String> {
        let args: Vec<String> = line.split(' ').map(str::to_string).collect();
        parse(&args, &FLAGS, &mut "typed".as_bytes())
    }

    #[test]
    fn flags_become_typed_parameters() {
        let args = run("word --app=a=b --window-id 7 --x -1.5 --text-stdin --json -- run --app z").unwrap();
        assert_eq!(Value::Object(args.params), json!({ "app": "a=b", "windowId": 7, "x": -1.5, "text": "typed" }));
        assert_eq!((args.words, args.rest), (vec!["word".into()], vec!["run".into(), "--app".into(), "z".into()]));
        for (line, error) in [
            ("--ap x", "unknown flag: --ap"),
            ("--app-stdin", "unknown flag: --app-stdin"),
            ("--app", "--app needs a value"),
            ("--window-id -1", "--window-id needs a whole number"),
            ("--x inf", "--x needs a number"),
            ("--app a --app b", "--app was given twice"),
        ] {
            assert_eq!(run(line).unwrap_err(), error);
        }
    }
}
