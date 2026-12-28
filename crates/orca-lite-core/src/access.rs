//! What an agent may do in one turn. Every layer names these four modes with the same words.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessMode {
    Read,
    /// Plans first; becomes `Edit` for the one turn the user approves.
    Ask,
    /// Changes files inside the workspace, with the limits each CLI has.
    Edit,
    /// No sandbox and no questions. Only ever chosen by the user, never a default.
    Full,
}

impl AccessMode {
    pub const ALL: [Self; 4] = [Self::Read, Self::Ask, Self::Edit, Self::Full];

    pub fn parse(mode: &str) -> Result<Self, String> {
        Self::ALL.into_iter().find(|m| m.as_str() == mode).ok_or_else(|| "Unknown permission mode".into())
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Ask => "ask",
            Self::Edit => "edit",
            Self::Full => "full",
        }
    }

    /// An approval lifts `Ask` to `Edit` and nothing else.
    pub fn approved(self, approved: bool) -> Self {
        if approved && self == Self::Ask { Self::Edit } else { self }
    }

    pub fn can_edit(self) -> bool {
        matches!(self, Self::Edit | Self::Full)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_round_trip_and_an_approval_never_gives_full_access() {
        for mode in AccessMode::ALL {
            assert_eq!(AccessMode::parse(mode.as_str()), Ok(mode));
            assert_eq!(mode.approved(true) == AccessMode::Full, mode == AccessMode::Full);
        }
        for bad in ["", "FULL", "yes", "full ", "auto"] {
            assert!(AccessMode::parse(bad).is_err(), "{bad:?}");
        }
        assert_eq!(AccessMode::ALL.map(AccessMode::can_edit), [false, false, true, true]);
        assert_eq!(AccessMode::Ask.approved(true), AccessMode::Edit);
        assert_eq!(AccessMode::Ask.approved(false), AccessMode::Ask);
        assert_eq!(AccessMode::Read.approved(true), AccessMode::Read);
    }
}
