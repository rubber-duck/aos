//! Run one case per process for a separate Linux resident-memory high-water mark.
use super::*;

pub(super) struct Profile {
    records: usize,
    pub(super) dimensions: usize,
    stride: usize,
}

#[test]
#[ignore = "release Atlas latency and Linux process RSS benchmark"]
fn release_atlas_memory_and_latency() -> Result<()> {
    fn setting(name: &str, default: usize) -> Result<usize> {
        match std::env::var(name) {
            Ok(value) => value.parse().map_err(|_| format!("invalid {name}")),
            Err(std::env::VarError::NotPresent) => Ok(default),
            Err(e) => Err(e.to_string()),
        }
    }
    let profile = Profile {
        records: setting("ATLAS_RECORDS", 100_000)?,
        dimensions: setting("ATLAS_DIMENSIONS", 768)?,
        stride: setting("ATLAS_EMBED_EVERY", 1)?,
    };
    if profile.records < 9 || profile.dimensions < 2 || profile.stride == 0 {
        return Err(
            "Atlas needs at least 9 records, 2 dimensions and a positive embedding stride".into(),
        );
    }
    smol::block_on(atlas(AtlasCase::Profile(profile)))
}

fn memory() -> Result<Value> {
    let status = fs::read_to_string("/proc/self/status").map_err(io)?;
    let kib = |label: &str| -> Result<u64> {
        status
            .lines()
            .find_map(|line| line.strip_prefix(label))
            .and_then(|s| s.split_whitespace().next())
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| format!("missing {label} in Linux process status"))
    };
    Ok(json!({"rss_kib":kib("VmRSS:")?, "peak_kib":kib("VmHWM:")?}))
}

impl Profile {
    // A deterministic dense vector. The negative first coordinate keeps the
    // known Atlas facts at the top for the embedder's unit-axis query.
    fn note(&self, id: usize, revision: usize) -> Value {
        let mut data = json!({"kind":"assertion","subject":"notes","predicate":"NOTE","object":"soak",
            "text":"Atlas thermal qualification log. ".repeat(16)});
        if id.is_multiple_of(self.stride) {
            let mut state = 1 + id as u64 + ((revision as u64) << 32);
            let mut vector = Vec::with_capacity(self.dimensions);
            for _ in 0..self.dimensions {
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                vector.push(((state >> 53) as i32 - 1024) as f32 / 1024.);
            }
            vector[0] = -vector[0].abs();
            data["embedding"] = json!({"model":MODEL,"vector":vector});
        }
        json!({"id":format!("note-{id}"), "scope":"engineering", "data":data})
    }

    pub(super) async fn run(
        &self,
        admin: &Context,
        support: &Context,
        release: &Context,
    ) -> Result<()> {
        call(
            admin,
            ATLAS,
            "graph.apply",
            json!({"puts":[entity("notes","engineering")]}),
        )
        .await?;
        let baseline = memory()?;
        let notes = self.records - 8;
        let start = Instant::now();
        let mut version = Value::Null;
        let mut batch = Vec::new();
        let mut bytes = 0;
        for i in 0..notes {
            let put = self.note(i, 0);
            let size = serde_json::to_vec(&put).map_err(|e| e.to_string())?.len() + 1;
            // Leave room for the signed AoS envelope while keeping the historical 48-note batch.
            if !batch.is_empty() && (bytes + size > 60 * 1024 || batch.len() == 48) {
                let result = call(admin, ATLAS, "graph.apply", json!({"puts":batch})).await?;
                if version.is_null() {
                    version = result["versions"]["note-0"].clone();
                }
                batch.clear();
                bytes = 0;
            }
            batch.push(put);
            bytes += size;
            if (i + 1).is_multiple_of(10_000) {
                eprintln!(
                    "Atlas seed progress {}/{} after {:.1}s",
                    i + 1,
                    notes,
                    start.elapsed().as_secs_f64()
                );
            }
        }
        let result = call(admin, ATLAS, "graph.apply", json!({"puts":batch})).await?;
        if version.is_null() {
            version = result["versions"]["note-0"].clone();
        }
        let seed_seconds = start.elapsed().as_secs_f64();
        let seeded = memory()?;
        let mut update_us = Vec::new();
        let mut search_us = Vec::new();
        for revision in 1..=32 {
            let mut update = self.note(0, revision);
            update["expectedVersion"] = version;
            let payload = json!({"puts":[update]});
            let start = Instant::now();
            let result = call(admin, ATLAS, "graph.apply", payload).await?;
            let update = start.elapsed().as_micros();
            version = result["versions"]["note-0"].clone();
            let start = Instant::now();
            let hits = exercise(admin, release, "graph.search", search()).await?;
            let search = start.elapsed().as_micros();
            assert_eq!(ids(&hits["hits"]), ["a3", "a2"]);
            if revision > 1 {
                update_us.push(update);
                search_us.push(search);
            }
        }
        update_us.sort_unstable();
        search_us.sort_unstable();
        let source = memory()?;
        eprintln!(
            "Atlas source records={} rss={source}, seed={seed_seconds:.2}s",
            self.records
        );
        let support_snapshot = self.snapshot(admin, support, 3, &["a1"]).await?;
        let release_snapshot = self
            .snapshot(admin, release, self.records - 2, &["a2", "a1"])
            .await?;
        let result = json!({"records":self.records,"dimensions":self.dimensions,"embed_every":self.stride,
            "vectors":3+notes.div_ceil(self.stride),"baseline":baseline,"after_seed":seeded,"source":source,
            "seed_s":seed_seconds,"update_p50_us":update_us[15],"update_p95_us":update_us[29],
            "search_p50_us":search_us[15],"search_p95_us":search_us[29],
            "support":support_snapshot,"release":release_snapshot});
        eprintln!("ATLAS_PROFILE {result}");
        Ok(())
    }

    async fn snapshot(
        &self,
        admin: &Context,
        reader: &Context,
        count: usize,
        hits: &[&str],
    ) -> Result<Value> {
        let start = Instant::now();
        let reference = exercise(admin, reader, "graph.snapshot", json!({})).await?;
        let exported = Instant::now();
        let resolved = exercise(admin, reader, "resolve", reference["stream"].clone()).await?;
        let file = pull_file(resolved, None, None).await?;
        let transferred = Instant::now();
        let bytes = file.metadata().map_err(io)?.len();
        let before_install = memory()?;
        eprintln!(
            "Atlas {} snapshot {} bytes transferred; installing {} records",
            reader.actor.address, bytes, count
        );
        // Bulk work runs outside a control request. Each export and resolution
        // uses the ordinary request deadline and the stream verifies its end.
        let mut replica = Replica::default();
        let installing = Instant::now();
        replica
            .refresh_reader(async { Ok(BufReader::new(file)) })
            .await?;
        let installed = Instant::now();
        let after_install = memory()?;
        let view = replica.view().ok_or("snapshot was not installed")?;
        assert_eq!(view.record_count(), count);
        let mut query = vec![0.; self.dimensions];
        query[0] = 1.;
        let found = view.search(&query, MODEL, 2, &view.scopes())?;
        assert_eq!(found.iter().map(|r| r.id).collect::<Vec<_>>(), hits);
        Ok(
            json!({"records":count,"bytes":bytes,"export_ms":(exported-start).as_secs_f64()*1e3,
            "resolve_transfer_ms":(transferred-exported).as_secs_f64()*1e3,"install_ms":(installed-installing).as_secs_f64()*1e3,
            "total_ms":(installed-start).as_secs_f64()*1e3,"before_install":before_install,"installed":after_install}),
        )
    }
}
