//! Run with cargo test --release -p aos-core --test token_store_performance -- --ignored --nocapture
use aos_core::{authorization::ResolvedAuthority, tokens::TokenStore};
use serde_json::json;
use std::{hint::black_box, time::Instant};

fn measure<R>(operation: &str, entries: usize, mut run: impl FnMut() -> R) {
    let mut batch = |count: u64| {
        let start = Instant::now();
        for _ in 0..count {
            black_box(run());
        }
        start.elapsed().as_nanos() as f64
    };
    let mut count = 1;
    while batch(count) < 10_000_000.0 {
        count *= 2;
    }
    let mut samples = (0..9)
        .map(|_| batch(count) / count as f64)
        .collect::<Vec<_>>();
    samples.sort_by(f64::total_cmp);
    println!(
        "{}",
        json!({
            "operation":operation, "entries":entries, "batch":count,
            "median_ns":samples[samples.len()/2], "samples_ns":samples,
        })
    );
}

// Hold time fixed so that ordinary reuse and pressure eviction are measured
// independently of token expiry and how fast a particular machine runs.
fn populated(entries: usize) -> TokenStore {
    let mut store = TokenStore::new([1; 32], "bench".into());
    for i in 0..entries {
        store
            .issue_reply("source", "sink", &format!("m{i}"), 100)
            .unwrap();
    }
    store
}

// Choose a late match in the original issuer/ID ordering. This also exercises
// multiple distinct grants instead of measuring a miss among only replies.
fn lookup_workload(entries: usize) {
    let mut store = TokenStore::new([1; 32], "bench".into());
    let authority = ResolvedAuthority {
        subject: "source".into(),
        administrator: false,
        policy_version: 7,
        grants: Default::default(),
        bindings: vec![],
    };
    let selected = (1..=entries)
        .map(|i| {
            store
                .issue(&format!("t{i}"), authority.clone(), None, 100)
                .unwrap()
        })
        .max_by(|a, b| a.claims.jti.cmp(&b.claims.jti))
        .unwrap();
    let target = &selected.claims.target;
    let issuer = store.issuer.id.clone();
    let signed = selected.signed().to_owned();
    measure("grant_hit", entries, || {
        store.cached("source", target, 7, black_box(100)).unwrap()
    });
    measure("grant_miss", entries, || {
        store.cached("source", "absent", 7, black_box(100))
    });
    measure("signed_hit", entries, || {
        store
            .import(&signed, &issuer, "source", target, None, black_box(100))
            .unwrap()
    });
}

#[test]
#[ignore = "release token store scaling benchmark"]
fn token_store_scaling() {
    for entries in [16, 128, 512, 1023] {
        let mut store = populated(entries);
        measure("gc", entries, || store.gc(black_box(100)));
        measure("negative_cached", entries, || {
            store.cached("source", "sink", 0, black_box(100))
        });
        measure("reuse_issue", entries, || {
            store
                .issue_reply("source", "sink", black_box("m1"), 100)
                .unwrap()
        });
        lookup_workload(entries);
    }
    let mut store = populated(1024);
    let mut serial = 1024;
    measure("new_reply_at_capacity", 1024, || {
        serial += 1;
        store
            .issue_reply("source", "sink", &format!("m{serial}"), 100)
            .unwrap()
    });
}
