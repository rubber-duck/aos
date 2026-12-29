//! What became of a press. Accepted is not completed, so a press is held until
//! somebody who heard of it says how it went. Nothing here guesses. Each rule,
//! and why it holds, is in docs/architecture/stage.md.
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Held,
    Done,
    Failed,
    Unknown,
}

/// What an agent says about a press, in an update.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Word {
    Working,
    Done,
    Failed(String),
}
impl Word {
    /// Take the word out of a patch. It is no field of the element, so that it
    /// never clashes with what somebody else writes.
    pub(super) fn take(id: &str, fields: &mut Fields) -> Result<Option<Self>> {
        let word = fields.remove("press").unwrap_or_default();
        let reason = fields.remove("reason").unwrap_or_default();
        let reason = line(reason.as_str().unwrap_or_default());
        match word.as_str() {
            Some("working") => Ok(Some(Self::Working)),
            Some("done") => Ok(Some(Self::Done)),
            Some("failed") if reason.is_empty() => {
                Err(format!("{id}: Say why in reason, in a few words"))
            }
            Some("failed") => Ok(Some(Self::Failed(reason))),
            None if word.is_null() => Ok(None),
            _ => Err(format!("{id}: Use working, done or failed for press")),
        }
    }
}

/// How far one agent is with a press.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Stand {
    /// On its way. The agent may still be busy with something else.
    Sent,
    /// The turn that runs has it, and should say what came of it.
    Heard,
    /// The agent said that it goes on. Once that turn has ended, this names
    /// the line of work that it goes on with.
    Working(Option<String>),
    /// Nothing more can be expected from it.
    Over,
}
impl Stand {
    /// Where it stands after a turn that had it, or a later one of this agent.
    fn after(&self, line: &str, completed: bool, waiting: Option<&[String]>) -> Self {
        let Self::Working(since) = self else {
            return Self::Over;
        };
        let of = since.as_deref().unwrap_or(line);
        // Work that was stopped does not go on.
        let stopped = of == line && !completed;
        let goes_on = match waiting {
            // It waits for an answer, in whichever turn that arrives.
            Some(waiting) => waiting.iter().any(|w| w == of),
            // Unknown, so it gets one more turn.
            None => since.is_none() || of != line,
        };
        if goes_on && !stopped {
            Self::Working(Some(of.to_owned()))
        } else {
            Self::Over
        }
    }
}

/// How an agent stopped working on a press.
#[derive(Clone, Debug)]
pub enum End {
    /// A turn ended. Turns that continue the same work share a line.
    Turn {
        line: String,
        completed: bool,
        /// The lines that go on, because an answer is still to come, if the
        /// agent's runtime said so.
        waiting: Option<Vec<String>>,
    },
    /// The agent itself is no longer there.
    Gone,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Press {
    /// The screen that sends it chooses this, so that it can send it again.
    pub id: String,
    /// What was drawn when the user pressed.
    pub revision: u64,
    /// The last word of an agent, unless that was "working".
    #[serde(default)]
    word: Option<Word>,
    /// Whether any agent has ever had it.
    #[serde(default)]
    told: bool,
    #[serde(default)]
    agents: BTreeMap<String, Stand>,
}
impl Press {
    /// `agents` are those who will hear of it and can say what came of it.
    pub fn new(id: String, revision: u64, agents: impl IntoIterator<Item = String>) -> Self {
        Self {
            id,
            revision,
            word: None,
            told: false,
            agents: agents.into_iter().map(|a| (a, Stand::Sent)).collect(),
        }
    }
    pub fn state(&self) -> State {
        match self.word {
            Some(Word::Done) => State::Done,
            Some(Word::Failed(_)) => State::Failed,
            _ if self.agents.values().any(|s| *s != Stand::Over) => State::Held,
            _ if self.told => State::Unknown,
            // It is certain that nobody acts on it.
            _ => State::Failed,
        }
    }
    pub fn reason(&self) -> Option<&str> {
        match &self.word {
            Some(Word::Failed(reason)) => Some(reason),
            None if self.state() == State::Failed => Some("Its agent has ended."),
            _ => None,
        }
    }
}

/// The last press of each control, by element. The Stage's own Send is `stage`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Presses(BTreeMap<String, Press>);
impl Presses {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &Press)> {
        self.0.iter()
    }
    pub fn get(&self, control: &str) -> Option<&Press> {
        self.0.get(control)
    }
    pub fn any_held(&self) -> bool {
        self.0.values().any(|p| p.state() == State::Held)
    }
    /// The user did something new, so what went well before is old.
    pub fn forget_done(&mut self) -> bool {
        let before = self.0.len();
        self.0.retain(|_, p| p.state() != State::Done);
        self.0.len() != before
    }
    pub fn put(&mut self, control: &str, press: Press) {
        self.0.insert(control.into(), press);
    }
    fn find(&mut self, id: &str) -> Option<&mut Press> {
        self.0.values_mut().find(|p| p.id == id)
    }

    /// An agent gets it now. This comes before it is handed over, so that no
    /// answer can overtake it.
    pub fn heard(&mut self, agent: &str, id: &str) -> bool {
        let Some(press) = self.find(id) else {
            return false;
        };
        press.told = true;
        press.agents.insert(agent.into(), Stand::Heard);
        true
    }
    /// It could not be passed on to anybody.
    pub fn failed(&mut self, id: &str, reason: &str) -> bool {
        let Some(press) = self.find(id) else {
            return false;
        };
        press.agents.clear();
        press.word = Some(Word::Failed(reason.into()));
        true
    }
    /// The agent's mailbox did not take it.
    pub fn refused(&mut self, agent: &str, id: &str) {
        if let Some(press) = self.find(id) {
            press.agents.remove(agent);
            press.told = press.agents.values().any(|s| *s != Stand::Sent);
        }
    }
    /// The user took it back before the agent got it.
    pub fn withdrawn(&mut self, agent: &str, id: &str) -> bool {
        let Some(press) = self.find(id) else {
            return false;
        };
        if press.agents.get(agent) != Some(&Stand::Sent) {
            return false;
        }
        press.agents.remove(agent);
        if press.agents.is_empty() {
            self.0.retain(|_, p| p.id != id);
        }
        true
    }
    /// An agent says what became of it.
    pub fn said(&mut self, agent: &str, control: &str, word: Word) -> bool {
        let Some(press) = self.0.get_mut(control) else {
            return false;
        };
        // This press is still on its way, so the agent means an earlier one.
        if press.agents.get(agent) == Some(&Stand::Sent) {
            return false;
        }
        press.told = true;
        press.word = match word {
            Word::Working => {
                press.agents.insert(agent.into(), Stand::Working(None));
                None
            }
            word => Some(word),
        };
        true
    }
    /// An agent changed the control itself, without a word about the press.
    pub fn changed(&mut self, agent: &str, control: &str) -> bool {
        let Some(press) = self.0.get_mut(control) else {
            return false;
        };
        if press.state() != State::Held {
            // The old outcome does not belong to what is there now.
            self.0.remove(control);
        } else if press.agents.get(agent) == Some(&Stand::Heard) {
            press.word = Some(Word::Done);
        } else {
            // Either it has not heard of it, or it said that it goes on.
            return false;
        }
        true
    }
    /// The control is no longer there.
    pub fn removed(&mut self, control: &str) -> bool {
        self.0.remove(control).is_some()
    }
    /// The presses that this end is about. Take this when something ends, since
    /// the agent may have heard of the next press by the time that is worked
    /// off. A turn is not about one that is still on its way to the agent.
    pub fn open(&self, agent: &str, how: &End) -> Vec<String> {
        let concerned = |stand: &Stand| match how {
            End::Gone => *stand != Stand::Over,
            End::Turn { .. } => !matches!(stand, Stand::Over | Stand::Sent),
        };
        let all = self.0.values();
        all.filter(|p| p.agents.get(agent).is_some_and(concerned))
            .map(|p| p.id.clone())
            .collect()
    }
    /// Say of these presses that a turn or the agent itself has ended.
    pub fn ended(&mut self, agent: &str, ids: &[String], how: &End) -> bool {
        let mut touched = false;
        for id in ids {
            let stand = self.find(id).and_then(|p| p.agents.get_mut(agent));
            let Some(stand) = stand else {
                continue;
            };
            let next = match how {
                _ if *stand == Stand::Over => continue,
                End::Turn {
                    line,
                    completed,
                    waiting,
                } => stand.after(line, *completed, waiting.as_deref()),
                End::Gone => Stand::Over,
            };
            *stand = next;
            touched = true;
        }
        touched
    }
    /// A new process cannot know what the old one still did.
    pub fn restarted(&mut self) {
        for press in self.0.values_mut() {
            press.told |= press.state() == State::Held;
            press.agents.values_mut().for_each(|s| *s = Stand::Over);
        }
    }
}

impl Tree {
    /// What a control looks like, or nothing if it is not there. The Send of a
    /// Stage stands for all of its questions.
    pub fn face(&self, control: &str) -> Option<Value> {
        let face = |id: &str| {
            let mut fields = self.elements.get(id)?.fields.clone();
            // Where it stands says nothing about it.
            fields.remove("in");
            Some(Value::Object(fields))
        };
        if control != ROOT {
            return face(control);
        }
        let questions = self.iter().filter(|(_, e)| asks(e));
        self.submits()
            .then(|| questions.filter_map(|(id, _)| face(id)).collect())
    }
}
