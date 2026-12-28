//! Package source in a local bare git repository that AOS owns.
//!
//! Publishing prepares a commit and its tags under `refs/aos/pending/`. The
//! registry then saves its catalog, which decides whether the versions exist,
//! and `finish` moves the branch and adds the tags. After an interruption the
//! next start finishes or discards what is pending. Nothing here uses a network.
use super::{Manifest, Package, key, source_hash};
use crate::runtime::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const PENDING_BRANCH: &str = "refs/aos/pending/branch";
const PENDING_TAGS: &str = "refs/aos/pending/tags/";

/// Who made the commits in a repository. The operator chooses it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Author {
    pub name: String,
    pub email: String,
}
impl Author {
    pub fn check(&self) -> Result<()> {
        let valid = |text: &str| {
            !text.trim().is_empty()
                && !text.contains(['<', '>'])
                && !text.contains(char::is_control)
        };
        if !valid(&self.name) || !valid(&self.email) {
            return Err("Expected an author name and email without < or >".into());
        }
        Ok(())
    }
}

/// A new version and where it goes.
pub(super) struct Release<'a> {
    pub package: &'a Package,
    pub directory: &'a str,
    /// What the version was checked with, for its tag.
    pub checked: String,
}

/// A directory inside the repository, as git writes it.
pub(super) fn check_directory(directory: &str) -> Result<()> {
    if directory.contains('\\')
        || directory.contains(char::is_control)
        || directory
            .split('/')
            .any(|part| matches!(part, "" | "." | "..") || part.eq_ignore_ascii_case(".git"))
    {
        return Err(format!(
            "{directory:?} is not a directory inside a repository, such as packages/example"
        ));
    }
    Ok(())
}

/// Two packages cannot share a directory or contain each other.
pub(super) fn overlap(one: &str, other: &str) -> bool {
    let inside = |a: &str, b: &str| a == b || a.starts_with(&format!("{b}/"));
    inside(one, other) || inside(other, one)
}

struct Blob {
    mode: String,
    id: String,
}

pub(super) struct Repository {
    path: PathBuf,
}

impl Repository {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    /// Use the installed git without the user's settings, hooks or credentials.
    fn command(&self) -> Command {
        let mut command = Command::new("git");
        command.env_clear();
        if let Some(path) = std::env::var_os("PATH") {
            command.env("PATH", path);
        }
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .args(["-c", "core.hooksPath=/dev/null", "-c", "core.fsync=all"]);
        command
    }

    fn git(&self, args: &[&str], input: &[u8]) -> Result<Vec<u8>> {
        let mut command = self.command();
        command.arg("--git-dir").arg(&self.path).args(args);
        Self::run(command, input)
    }

    fn run(mut command: Command, input: &[u8]) -> Result<Vec<u8>> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Cannot run git: {e}"))?;
        let mut stdin = child.stdin.take().unwrap();
        let output = std::thread::scope(|scope| {
            // Write beside reading, so that neither pipe can fill up and stall.
            scope.spawn(move || {
                // If git stops early, its exit status says why.
                let _ = stdin.write_all(input);
            });
            child.wait_with_output()
        })
        .map_err(|e| e.to_string())?;
        if !output.status.success() {
            let error = String::from_utf8_lossy(&output.stderr);
            return Err(format!("git: {} ({})", error.trim(), output.status));
        }
        Ok(output.stdout)
    }

    fn text(&self, args: &[&str], input: &[u8]) -> Result<String> {
        String::from_utf8(self.git(args, input)?)
            .map(|text| text.trim_end().to_owned())
            .map_err(|e| e.to_string())
    }

    /// Create the repository unless it is there. One that you put there keeps
    /// its content.
    pub fn create(&self) -> Result<()> {
        if self.path.exists() {
            if self.text(&["rev-parse", "--is-bare-repository"], b"")? != "true" {
                return Err(format!("{} is not a bare repository", self.path.display()));
            }
            return Ok(());
        }
        let mut command = self.command();
        command
            .args([
                "init",
                "--quiet",
                "--bare",
                "--initial-branch=main",
                "--template=",
            ])
            .arg(&self.path);
        Self::run(command, b"").map(|_| ())
    }

    fn refs(&self) -> Result<BTreeMap<String, String>> {
        let list = self.text(&["for-each-ref", "--format=%(refname) %(objectname)"], b"")?;
        Ok(list
            .lines()
            .filter_map(|line| line.split_once(' '))
            .map(|(name, id)| (name.to_owned(), id.to_owned()))
            .collect())
    }

    fn branch(&self) -> Result<String> {
        self.text(&["symbolic-ref", "HEAD"], b"")
    }

    fn tree(&self, commit: &str, directory: Option<&str>) -> Result<BTreeMap<String, Blob>> {
        let directory = directory.map(|directory| format!("{directory}/"));
        let mut args = vec!["ls-tree", "-r", "-z", commit, "--"];
        args.extend(directory.as_deref());
        let list = String::from_utf8(self.git(&args, b"")?).map_err(|e| e.to_string())?;
        list.split_terminator('\0')
            .map(|entry| {
                let (blob, path) = entry.split_once('\t').ok_or("Unexpected git tree")?;
                let mut fields = blob.split(' ');
                let (Some(mode), Some(_), Some(id)) = (fields.next(), fields.next(), fields.next())
                else {
                    return Err("Unexpected git tree".to_owned());
                };
                let (mode, id) = (mode.to_owned(), id.to_owned());
                Ok((path.to_owned(), Blob { mode, id }))
            })
            .collect()
    }

    fn blobs<'a>(&self, ids: impl Iterator<Item = &'a str>) -> Result<Vec<String>> {
        let ids: Vec<_> = ids.collect();
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let output = self.git(&["cat-file", "--batch"], (ids.join("\n") + "\n").as_bytes())?;
        let mut rest = output.as_slice();
        ids.iter()
            .map(|id| {
                let end = rest.iter().position(|b| *b == b'\n');
                let header = String::from_utf8_lossy(&rest[..end.unwrap_or(0)]).into_owned();
                let size = header
                    .strip_prefix(&format!("{id} blob "))
                    .and_then(|size| size.parse::<usize>().ok())
                    .ok_or_else(|| format!("git has no file {id}"))?;
                let start = header.len() + 1;
                let content = rest.get(start..start + size).ok_or("git stopped early")?;
                rest = &rest[(start + size + 1).min(rest.len())..];
                String::from_utf8(content.to_vec()).map_err(|_| format!("{id} is not UTF-8"))
            })
            .collect()
    }

    /// The files of a package are its manifest and every module below its
    /// directory. Everything else there belongs to the user.
    fn files(&self, commit: &str, directory: &str) -> Result<BTreeMap<String, Blob>> {
        let manifest = format!("{directory}/package.json");
        let mut files = self.tree(commit, Some(directory))?;
        files.retain(|path, _| *path == manifest || path.ends_with(".ts"));
        if let Some((path, _)) = files.iter().find(|(_, blob)| !blob.mode.starts_with("100")) {
            return Err(format!("{path} is not a regular file"));
        }
        Ok(files)
    }

    /// Read a package as it is in a commit. Missing if the directory has none.
    pub fn read(&self, commit: &str, directory: &str) -> Result<Option<Package>> {
        let files = self.files(commit, directory)?;
        if files.is_empty() {
            return Ok(None);
        }
        let texts = self.blobs(files.values().map(|blob| blob.id.as_str()))?;
        let mut manifest = None;
        let mut modules = BTreeMap::new();
        for (path, text) in files.keys().zip(texts) {
            let member = &path[directory.len() + 1..];
            if member == "package.json" {
                let parsed: Manifest =
                    serde_json::from_str(&text).map_err(|e| format!("{path}: {e}"))?;
                manifest = Some(parsed);
            } else {
                modules.insert(format!("./{member}"), text);
            }
        }
        let manifest = manifest
            .ok_or_else(|| format!("{directory} has TypeScript files and no package.json"))?;
        Ok(Some(Package { manifest, modules }))
    }

    /// Refuse what publishing would overwrite or duplicate on the branch.
    fn check_tip(
        &self,
        tip: &str,
        releases: &[Release],
        known: &dyn Fn(&Package) -> bool,
    ) -> Result<bool> {
        let mut unchanged = true;
        for release in releases {
            let name = &release.package.manifest.name;
            let Some(found) = self.read(tip, release.directory)? else {
                unchanged = false;
                continue;
            };
            if found.manifest.name != *name || !known(&found) {
                return Err(format!(
                    "{} in the repository has source that is not a published version of {name}. Publishing would overwrite it",
                    release.directory
                ));
            }
            unchanged &= source_hash(&found) == source_hash(release.package);
        }
        let manifests: BTreeMap<_, _> = self
            .tree(tip, None)?
            .into_iter()
            .filter(|(path, blob)| path.ends_with("/package.json") && blob.mode.starts_with("100"))
            .collect();
        let texts = self.blobs(manifests.values().map(|blob| blob.id.as_str()))?;
        for (path, text) in manifests.keys().zip(texts) {
            // Other projects can keep any kind of package.json here.
            let manifest: Value = serde_json::from_str(&text).unwrap_or_default();
            let directory = path.trim_end_matches("/package.json");
            if let Some(release) = releases.iter().find(|release| {
                manifest.get("manifestVersion").is_some()
                    && manifest["name"] == release.package.manifest.name
                    && directory != release.directory
            }) {
                return Err(format!(
                    "The repository already has {} in {directory}",
                    release.package.manifest.name
                ));
            }
        }
        Ok(unchanged)
    }

    /// Write a commit with these versions and a tag for each, without touching
    /// the branch. `known` tells whether a source is a published version.
    pub fn prepare(
        &self,
        author: &Author,
        message: &str,
        releases: &[Release],
        known: &dyn Fn(&Package) -> bool,
    ) -> Result<String> {
        let refs = self.refs()?;
        let tag = |release: &Release| {
            let manifest = &release.package.manifest;
            key(&manifest.name, &manifest.version)
        };
        for release in releases {
            if refs.contains_key(&format!("refs/tags/{}", tag(release))) {
                return Err(format!("The repository already has a tag {}", tag(release)));
            }
            for member in release.package.modules.keys() {
                check_directory(member.trim_start_matches("./"))?;
            }
        }
        let tip = refs.get(&self.branch()?);
        let unchanged = match tip {
            Some(tip) => self.check_tip(tip, releases, known)?,
            None => false,
        };
        let time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_secs();
        // UTC, so that a commit does not tell where the host is.
        let person = format!(
            "{} <{}> {time} +0000",
            author.name.trim(),
            author.email.trim()
        );
        let commit = if let (true, Some(tip)) = (unchanged, tip) {
            tip.clone()
        } else {
            let mut import = Vec::new();
            let data = |import: &mut Vec<u8>, text: &str| {
                import.extend(format!("data {}\n{text}\n", text.len()).into_bytes());
            };
            import.extend(
                format!("commit {PENDING_BRANCH}\nauthor {person}\ncommitter {person}\n")
                    .into_bytes(),
            );
            data(&mut import, message);
            if let Some(tip) = tip {
                import.extend(format!("from {tip}\n").into_bytes());
                for release in releases {
                    for path in self.files(tip, release.directory)?.keys() {
                        import.extend(format!("D {}\n", quoted(path)).into_bytes());
                    }
                }
            }
            for release in releases {
                let mut file = |member: &str, text: &str| {
                    let path = quoted(&format!("{}/{member}", release.directory));
                    import.extend(format!("M 100644 inline {path}\n").into_bytes());
                    data(&mut import, text);
                };
                let manifest = serde_json::to_string_pretty(&release.package.manifest)
                    .map_err(|e| e.to_string())?;
                file("package.json", &(manifest + "\n"));
                for (member, text) in &release.package.modules {
                    file(member.trim_start_matches("./"), text);
                }
            }
            import.extend(b"done\n");
            self.git(&["fast-import", "--quiet", "--done"], &import)?;
            self.refs()?
                .remove(PENDING_BRANCH)
                .ok_or("git made no commit")?
        };
        let mut update = format!("start\nupdate {PENDING_BRANCH} {commit}\n");
        for release in releases {
            let tag = tag(release);
            let object = format!(
                "object {commit}\ntype commit\ntag {tag}\ntagger {person}\n\n{}\n",
                release.checked
            );
            let id = self.text(&["mktag"], object.as_bytes())?;
            update += &format!("create {PENDING_TAGS}{tag} {id}\n");
        }
        self.git(
            &["update-ref", "--stdin"],
            (update + "prepare\ncommit\n").as_bytes(),
        )?;
        // Reading it back is the only proof that the commit holds this source.
        for release in releases {
            let found = self.read(&commit, release.directory)?;
            if found.map(|found| source_hash(&found)) != Some(source_hash(release.package)) {
                return Err(format!("git did not keep the source of {}", tag(release)));
            }
        }
        Ok(commit)
    }

    /// The commit of an interrupted or unfinished publication.
    pub fn pending(&self) -> Result<Option<String>> {
        Ok(self.refs()?.remove(PENDING_BRANCH))
    }

    /// Move the branch and add the tags, all at once. A branch that somebody
    /// moved in the meantime stays there, and so does a tag somebody made.
    pub fn finish(&self) -> Result<()> {
        let refs = self.refs()?;
        let Some(commit) = refs.get(PENDING_BRANCH) else {
            return Ok(());
        };
        let branch = self.branch()?;
        let mut update = String::from("start\n");
        let mut moved = false;
        match refs.get(&branch) {
            None => update += &format!("create {branch} {commit}\n"),
            Some(tip) if tip == commit => {}
            Some(tip) => {
                let others = format!("{commit}..{tip}");
                if self.text(&["rev-list", "-1", &others], b"")?.is_empty() {
                    update += &format!("update {branch} {commit} {tip}\n");
                } else {
                    moved = true;
                }
            }
        }
        for (name, id) in &refs {
            if let Some(tag) = name.strip_prefix(PENDING_TAGS)
                && !refs.contains_key(&format!("refs/tags/{tag}"))
            {
                update += &format!("create refs/tags/{tag} {id}\n");
            }
        }
        self.git(
            &["update-ref", "--stdin"],
            (update + &Self::drop_pending(&refs) + "prepare\ncommit\n").as_bytes(),
        )?;
        if moved {
            return Err(format!(
                "Somebody moved {branch} during publication. The new version has its tag, and the branch does not contain it"
            ));
        }
        Ok(())
    }

    fn drop_pending(refs: &BTreeMap<String, String>) -> String {
        refs.iter()
            .filter(|(name, _)| *name == PENDING_BRANCH || name.starts_with(PENDING_TAGS))
            .map(|(name, id)| format!("delete {name} {id}\n"))
            .collect()
    }

    /// Forget a commit that never became a version.
    pub fn discard(&self) -> Result<()> {
        let update = format!(
            "start\n{}prepare\ncommit\n",
            Self::drop_pending(&self.refs()?)
        );
        self.git(&["update-ref", "--stdin"], update.as_bytes())
            .map(|_| ())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

fn quoted(path: &str) -> String {
    format!("\"{}\"", path.replace('\\', "\\\\").replace('"', "\\\""))
}
