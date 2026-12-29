use super::*;

fn open(by: &str, elements: Value) -> Tree {
    Tree::new(by, "Ingest pipeline", &elements, Map::new()).unwrap()
}
fn stores() -> Tree {
    open(
        "/a",
        json!([
            {"id":"map","type":"graph","label":"Pipeline",
                "graph":"flowchart LR\n gateway --> parser --> events-db"},
            {"id":"stores","type":"group","label":"Stores","children":[
                {"id":"events-db","type":"item","kind":"database","label":"events-db","status":"92% full"},
                {"id":"archive","type":"item","label":"archive"}]},
            {"id":"clean","type":"button","label":"Free up space"}
        ]),
    )
}
fn ids<'a>(tree: &'a Tree, id: &str) -> Vec<&'a str> {
    tree.children(id).map(String::as_str).collect()
}
#[track_caller]
fn applied(tree: &mut Tree, by: &str, update: Value) -> Change {
    match tree.update(by, &update).unwrap() {
        Outcome::Applied(change) => change,
        Outcome::Conflict(conflicts) => panic!("{conflicts:?}"),
    }
}
#[track_caller]
fn refused(tree: &mut Tree, by: &str, update: Value) -> Value {
    let before = json!(tree);
    let result = tree.update(by, &update).unwrap();
    assert_eq!(json!(tree), before);
    match result {
        Outcome::Conflict(conflicts) => json!(conflicts),
        Outcome::Applied(change) => panic!("{change:?}"),
    }
}

#[test]
fn an_update_changes_only_what_it_names() {
    let mut tree = stores();
    assert_eq!(ids(&tree, ROOT), ["map", "stores", "clean"]);
    assert_eq!(
        ids(&tree, "map"),
        ["map/gateway", "map/parser", "map/events-db"]
    );
    let change = applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"events-db","status":"97% full","attention":true},
            {"id":"cache","type":"item","label":"cache","after":"events-db"}],
            "remove":["archive"]}),
    );
    assert_eq!(
        change.set.keys().collect::<Vec<_>>(),
        ["cache", "events-db"]
    );
    assert_eq!(change.remove, ["archive"]);
    assert_eq!(change.set["events-db"]["label"], "events-db");
    assert_eq!(ids(&tree, "stores"), ["events-db", "cache"]);
    // The same again changes nothing, and is no revision.
    let revision = tree.revision;
    let again = json!({"set":[{"id":"events-db","status":"97% full"}],"remove":["archive"]});
    assert!(applied(&mut tree, "/a", again).is_empty());
    assert_eq!(tree.revision, revision);
    // One node of a graph, with a connection that comes with it.
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"map/parser","attention":true},
            {"id":"map/cache","type":"item","label":"Cache","to":["map/events-db"]}]}),
    );
    assert_eq!(ids(&tree, "map").last(), Some(&"map/cache"));
    // Writing the graph again keeps the nodes it still has.
    let change = applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"map","graph":"flowchart LR\n gateway --> parser"}]}),
    );
    assert_eq!(change.remove, ["map/cache", "map/events-db"]);
    assert!(tree.get("map/parser").unwrap().is("attention"));
    assert!(!tree.get("map/parser").unwrap().fields.contains_key("to"));
}

#[test]
fn elements_move_and_keep_their_order() {
    let mut tree = open("/a", json!([{"id":"g","type":"group","label":"G"}]));
    for i in 0..60 {
        // Always the same gap, until there is no room left in it.
        let after = if i == 0 { Value::Null } else { json!("first") };
        let id = if i == 0 {
            "first".into()
        } else {
            format!("n{i}")
        };
        let set = json!({"set":[{"id":id,"type":"text","label":"x","in":"g","after":after}]});
        applied(&mut tree, "/a", set);
    }
    let order = ids(&tree, "g");
    assert_eq!((order[0], order[1], order[59]), ("first", "n59", "n1"));
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"n1","after":null},{"id":"n2","in":null}]}),
    );
    assert_eq!(ids(&tree, "g")[0], "n1");
    assert_eq!(ids(&tree, ROOT), ["g", "n2"]);
    // A container can be named before it is described.
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"inner","type":"text","label":"x","in":"outer"},
            {"id":"outer","type":"group","label":"Outer","in":"g"}]}),
    );
    assert_eq!(ids(&tree, "outer"), ["inner"]);
    for (update, why) in [
        (json!({"set":[{"id":"g","in":"outer"}]}), "inside itself"),
        (json!({"set":[{"id":"g","in":"g"}]}), "inside itself"),
        (json!({"set":[{"id":"n3","in":"nowhere"}]}), "no element"),
        (json!({"set":[{"id":"n3","in":"n4"}]}), "cannot hold"),
        (
            json!({"set":[{"id":"n3","after":"n2","in":"g"}]}),
            "not beside",
        ),
        (json!({"set":[{"id":"new","label":"x"}]}), "no element"),
        (json!({"set":[{"id":"n3","type":"group"}]}), "Use replace"),
        (
            json!({"set":[{"id":"n3","label":"\u{200b}"}]}),
            "visible text",
        ),
        (json!({"set":[{"id":"n3","colour":"red"}]}), "no colour"),
        (
            json!({"set":[{"id":"n3","label":"a"},{"id":"n3","label":"b"}]}),
            "twice",
        ),
        (json!({"set":[{"id":"n 3","label":"a"}]}), "needs letters"),
        (json!({"remove":["stage"]}), "Close"),
        (
            json!({"set":[{"id":"c","type":"choice","label":"?","options":["a","a\u{200b}"]}]}),
            "different",
        ),
        (
            json!({"set":[{"id":"p","type":"progress","label":"?","value":2}]}),
            "0 to 1",
        ),
        // The part that is right must not stay behind either.
        (
            json!({"set":[{"id":"n5","label":"new"},{"id":"n4","in":"nowhere"}]}),
            "no element",
        ),
    ] {
        let before = json!(tree);
        let error = tree.update("/a", &update).unwrap_err();
        assert!(error.contains(why), "{error}");
        assert_eq!(json!(tree), before, "{update}");
    }
}

#[test]
fn nobody_overwrites_what_they_have_not_seen() {
    let mut tree = stores();
    // Different fields of one element, and new ones in one group.
    applied(
        &mut tree,
        "/b",
        json!({"set":[{"id":"events-db","attention":true}]}),
    );
    applied(
        &mut tree,
        "/b",
        json!({"set":[{"id":"cache","type":"item","label":"cache","in":"stores"}]}),
    );
    let seen = tree.revision;
    let write = |status: &str| json!({"id":"events-db","status":status});
    let clash = refused(&mut tree, "/b", json!({"set":[write("97% full")]}));
    assert_eq!(
        clash,
        json!([{"id":"events-db","field":"status","by":"/a"}])
    );
    applied(
        &mut tree,
        "/b",
        json!({"base":seen,"set":[write("97% full")]}),
    );
    // Even the same value, because it may be the result of the same count.
    refused(
        &mut tree,
        "/a",
        json!({"base":seen,"set":[write("97% full")]}),
    );
    // Removing or replacing a group covers what others did inside it.
    refused(&mut tree, "/a", json!({"base":seen,"remove":["stores"]}));
    let group = json!({"id":"stores","type":"group","label":"Stores","children":[
        {"id":"archive","type":"item","label":"archive"}]});
    refused(&mut tree, "/a", json!({"base":seen,"replace":[group]}));
    let now = tree.revision;
    applied(&mut tree, "/b", json!({"base":now,"remove":["archive"]}));
    // Neither does an old copy bring back what somebody else removed.
    let gone = refused(&mut tree, "/a", json!({"base":now,"replace":[group]}));
    assert_eq!(gone[0]["check"], "gone");
    refused(
        &mut tree,
        "/a",
        json!({"base":now,"set":[{"id":"archive","label":"x"}]}),
    );
    let now = tree.revision;
    let change = applied(&mut tree, "/a", json!({"base":now,"replace":[group]}));
    assert_eq!(change.remove, ["cache", "events-db"]);
    assert_eq!(ids(&tree, "stores"), ["archive"]);
}

#[test]
fn conditions_cover_what_an_update_does_not_write() {
    let mut tree = stores();
    let note = |checks: Value| json!({"if":checks,"set":[{"id":"note","type":"text","label":"Delete old logs"}]});
    refused(
        &mut tree,
        "/b",
        note(json!([{"id":"events-db","is":{"status":"97% full"}}])),
    );
    refused(
        &mut tree,
        "/b",
        note(json!([{"id":"stores","exists":false}])),
    );
    refused(&mut tree, "/b", note(json!([{"id":"nothing","since":1}])));
    let seen = tree.revision;
    applied(&mut tree, "/a", json!({"set":[{"id":"archive","in":null}]}));
    // Nothing that is still in the group changed. It only lost something.
    refused(
        &mut tree,
        "/b",
        note(json!([{"id":"stores","since":seen,"subtree":true}])),
    );
    let seen = tree.revision;
    let all = json!([{"id":"stores","since":seen,"subtree":true},
        {"id":"events-db","is":{"status":"92% full","attention":null}},{"id":"note","exists":false}]);
    applied(&mut tree, "/b", note(all.clone()));
    refused(&mut tree, "/b", note(all));
    // A condition that holds says what the writer has seen.
    applied(
        &mut tree,
        "/b",
        json!({"if":[{"id":"events-db","since":seen}],"set":[{"id":"events-db","status":"80%"}]}),
    );
}

#[test]
fn a_reply_tells_what_others_did() {
    let mut tree = stores();
    let seen = tree.revision;
    applied(
        &mut tree,
        "/b",
        json!({"base":seen,"set":[{"id":"events-db","status":"95% full"}],
        "remove":["archive"]}),
    );
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"clean","label":"Clean"}]}),
    );
    let news = tree.news("/a", seen, 50_000);
    assert_eq!(news["base"], tree.revision);
    assert_eq!(news["removed"], json!(["archive"]));
    assert_eq!(news["changed"][0]["status"], "95% full");
    assert_eq!(news["changed"].as_array().unwrap().len(), 1);
    // What does not fit is not claimed to have been seen.
    let now = tree.revision;
    applied(
        &mut tree,
        "/b",
        json!({"base":now,"set":[{"id":"map","label":"Map"}]}),
    );
    let part = tree.news("/a", seen, 120);
    assert_eq!((&part["more"], &part["base"]), (&json!(true), &json!(now)));
    let rest = tree.news("/a", part["base"].as_u64().unwrap(), 50_000);
    assert_eq!(rest["changed"][0]["id"], "map");

    // The same Stage in pages, one element at a time.
    let (mut query, mut found) = (json!({}), Vec::new());
    loop {
        let page = tree.read(&query, 1).unwrap();
        found.extend(page["elements"].as_array().unwrap().clone());
        assert_eq!(page["base"].is_u64(), page["next"].is_null());
        if page["next"].is_null() {
            break;
        }
        query["next"] = page["next"].clone();
    }
    assert_eq!(found.len(), tree.elements.len());
    let since = tree.read(&json!({"since":seen}), 50_000).unwrap();
    assert_eq!(since["removed"], json!(["archive"]));
    assert_eq!(since["elements"].as_array().unwrap().len(), 3);
    let part = tree.read(&json!({"id":"stores"}), 50_000).unwrap();
    assert!(part["base"].is_null());
    assert_eq!(part["elements"][1]["in"], "stores");
}

#[test]
fn what_the_user_enters_is_theirs() {
    let mut tree = open(
        "/a",
        json!([
            {"id":"form","type":"group","label":"Deploy","children":[
                {"id":"target","type":"choice","label":"Where?","options":["Staging","Production"]},
                {"id":"extras","type":"choice","label":"Also","options":["Tag","Notify"],"multiple":true},
                {"id":"count","type":"input","kind":"number","label":"Instances"},
                {"id":"day","type":"input","kind":"date","label":"Day"},
                {"id":"go","type":"button","label":"Deploy"}]},
            {"id":"done","type":"progress","label":"Build","value":0.2}
        ]),
    );
    let seen = tree.revision;
    let act = |tree: &mut Tree, id: &str, event: &str, value: Value| {
        tree.act(tree.revision, id, event, &value)
    };
    assert!(
        act(&mut tree, "go", "press", Value::Null)
            .unwrap_err()
            .contains("Choose")
    );
    assert!(act(&mut tree, "target", "choose", json!("Moon")).is_err());
    assert!(act(&mut tree, "count", "type", json!("two")).is_err());
    assert!(act(&mut tree, "day", "type", json!("2026-02-30")).is_err());
    assert!(act(&mut tree, "done", "press", Value::Null).is_err());
    let answer = act(&mut tree, "target", "choose", json!("Staging")).unwrap();
    // The button will tell this. Until then it is only kept.
    assert!(!tree.tells(&answer) && !answer.change.is_empty());
    act(&mut tree, "extras", "choose", json!(["Notify", "Tag"])).unwrap();
    act(&mut tree, "count", "type", json!(" 3 ")).unwrap();
    act(&mut tree, "day", "type", json!("2028-02-29")).unwrap();
    // An agent cannot replace it without having seen it, or by accident.
    let clash = refused(
        &mut tree,
        "/a",
        json!({"base":seen,"set":[{"id":"target","selected":"Production"}]}),
    );
    assert_eq!(clash[0]["by"], USER);
    let options = json!({"base":seen,"set":[{"id":"target","options":["Moon","Mars"]}]});
    assert_eq!(refused(&mut tree, "/a", options)[0]["field"], "selected");
    // Progress moves on while the user decides. The question must not.
    let looked = tree.revision;
    applied(&mut tree, "/a", json!({"set":[{"id":"done","value":0.9}]}));
    let press = tree.act(looked, "go", "press", &Value::Null).unwrap();
    assert!(tree.tells(&press) && press.settles);
    assert_eq!(
        json!(press.values),
        json!({"target":"Staging","extras":["Tag","Notify"],"count":3,"day":"2028-02-29"})
    );
    assert_eq!(
        tree.sentence("/s/stages/1", &press),
        "On your Stage \"Ingest pipeline\" (/s/stages/1): pressed \"Deploy\"\nWhere?: Staging\nAlso: Tag, Notify\nInstances: 3\nDay: 2028-02-29"
    );
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"extras","label":"And"}]}),
    );
    let late = tree.act(looked, "go", "press", &Value::Null);
    assert!(late.unwrap_err().contains("just changed"));

    // One question answers itself. Several get a button from the screen.
    let one = json!({"id":"q","type":"choice","label":"Ship it?","options":["Yes","No"]});
    let mut tree = open("/a", json!([one]));
    let answer = act(&mut tree, "q", "choose", json!("Yes")).unwrap();
    assert!(tree.tells(&answer) && answer.settles);
    assert!(act(&mut tree, ROOT, "press", Value::Null).is_err());
    let mut tree = open(
        "/a",
        json!([one, {"id":"why","type":"input","label":"Why?"}]),
    );
    let answer = act(&mut tree, "q", "choose", json!("Yes")).unwrap();
    assert!(!tree.tells(&answer));
    let sent = act(&mut tree, ROOT, "press", Value::Null).unwrap();
    assert!(
        tree.sentence("/s", &sent)
            .ends_with(": sent\nShip it?: Yes")
    );
}

/// Two sections, a warning above both, and a row that holds only buttons.
fn deployment() -> Tree {
    open(
        "/a",
        json!([
            {"id":"dry","type":"text","label":"This is a dry run"},
            {"id":"staging","type":"group","label":"Staging","children":[
                {"id":"db","type":"item","label":"staging-db","status":"healthy"},
                {"id":"host","type":"table","label":"Host","columns":["Name"],"select":true,"children":[
                    {"id":"r1","type":"item","cells":["web-1"]},
                    {"id":"r2","type":"item","cells":["web-2"]}]},
                {"id":"about","type":"text","label":"Restarts the service"},
                {"id":"build","type":"progress","label":"Build","value":0.1},
                {"id":"keys","type":"group","label":"Actions","children":[
                    {"id":"go","type":"button","label":"Deploy"},
                    {"id":"no","type":"button","label":"Cancel"}]}]},
            {"id":"other","type":"group","label":"Production","children":[
                {"id":"live","type":"item","label":"production-db"},
                {"id":"stop","type":"button","label":"Stop"}]}
        ]),
    )
}

#[test]
fn what_runs_in_a_graph_takes_no_press_away() {
    let mut tree = open(
        "/a",
        json!([
            {"id":"g","type":"graph","label":"Map","children":[
                {"id":"a","type":"item","label":"A","to":["b"]},
                {"id":"b","type":"item","label":"B"}]},
            {"id":"go","type":"button","label":"Deploy"}
        ]),
    );
    let seen = tree.revision;
    let runs = json!([{"id":"b","state":"busy"}]);
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"a","state":"busy","to":runs}]}),
    );
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"a","state":"error","to":[{"id":"b","state":"error"}]}]}),
    );
    tree.act(seen, "go", "press", &Value::Null).unwrap();
    // Another way is news, and what it reports later does not hide that.
    let other = json!([{"id":"b","dotted":true}]);
    applied(&mut tree, "/a", json!({"set":[{"id":"a","to":other}]}));
    let other = json!([{"id":"b","dotted":true,"state":"busy"}]);
    applied(&mut tree, "/a", json!({"set":[{"id":"a","to":other}]}));
    let why = tree.act(seen, "go", "press", &Value::Null).unwrap_err();
    assert!(why.contains("just changed"), "{why}");
}

#[test]
fn a_press_counts_only_for_what_the_user_saw() {
    let mut tree = deployment();
    tree.act(tree.revision, "host", "choose", &json!("r1"))
        .unwrap();
    let seen = tree.revision;
    let press = |update: Value| {
        let mut tree = tree.clone();
        applied(&mut tree, "/b", update);
        tree.act(seen, "go", "press", &Value::Null)
    };
    let base = |mut update: Value| {
        update["base"] = json!(seen);
        update
    };
    for update in [
        json!({"set":[{"id":"go","label":"Deploy everywhere"}]}),
        json!({"set":[{"id":"go","in":"other"}]}),
        json!({"set":[{"id":"no","label":"Later"}]}),
        json!({"set":[{"id":"keys","label":"Production"}]}),
        json!({"set":[{"id":"staging","label":"Production"}]}),
        json!({"set":[{"id":"stage","title":"Production"}]}),
        json!({"set":[{"id":"db","label":"production-db"}]}),
        json!({"set":[{"id":"db","detail":"eu-central-1"}]}),
        json!({"set":[{"id":"about","label":"Deletes the service"}]}),
        json!({"set":[{"id":"dry","label":"This is not a dry run"}]}),
        // The user picked another row than the one this would send.
        json!({"set":[{"id":"host","selected":"r2"}]}),
        json!({"set":[{"id":"r1","cells":["web-9"]}]}),
        json!({"set":[{"id":"new","type":"text","label":"For good","in":"staging"}]}),
        json!({"remove":["dry"]}),
        json!({"remove":["about"]}),
        json!({"remove":["db"]}),
        json!({"set":[{"id":"about","in":"other"}]}),
        json!({"replace":[{"id":"about","type":"progress","label":"Restart"}]}),
    ] {
        let why = press(base(update.clone())).unwrap_err();
        assert!(why.contains("just changed"), "{update}: {why}");
    }
    for update in [
        json!({"set":[{"id":"build","value":0.9,"status":"Linking"}]}),
        json!({"set":[{"id":"build","label":"Step 2 of 3"}]}),
        json!({"set":[{"id":"tests","type":"progress","label":"Tests","in":"staging"}]}),
        json!({"remove":["build"]}),
        json!({"set":[{"id":"db","status":"97% full","attention":true}]}),
        // Another group is about something else.
        json!({"set":[{"id":"live","label":"production-db-2"},{"id":"other","label":"Live"}]}),
        json!({"set":[{"id":"extra","type":"text","label":"x","in":"other"}],"remove":["live"]}),
        json!({"set":[{"id":"other","after":"dry"}]}),
    ] {
        if let Err(why) = press(base(update.clone())) {
            panic!("{update}: {why}");
        }
    }

    // What the user entered since then is known to them.
    tree.act(seen, "host", "choose", &json!("r2")).unwrap();
    let sent = tree.act(seen, "go", "press", &Value::Null).unwrap();
    assert_eq!(json!(sent.values), json!({"host":"r2"}));
    // Nobody can have seen what is still to come.
    let next = tree.revision + 1;
    assert!(tree.act(next, "go", "press", &Value::Null).is_err());

    // The only question is sent when it is picked, so it follows the rule too.
    let mut tree = open(
        "/a",
        json!([{"id":"env","type":"group","label":"Staging","children":[
            {"id":"ok","type":"choice","label":"Delete it?","options":["Yes","No"]}]}]),
    );
    let seen = tree.revision;
    let label = json!({"set":[{"id":"env","label":"Production"}]});
    applied(&mut tree, "/a", label);
    assert!(tree.act(seen, "ok", "choose", &json!("Yes")).is_err());
    tree.act(tree.revision, "ok", "choose", &json!("Yes"))
        .unwrap();
}

#[test]
fn a_press_remembers_a_question_removed_from_a_sibling_group() {
    let mut tree = open(
        "/a",
        json!([
            {"id":"a","type":"group","label":"Deploy","children":[
                {"id":"db","type":"item","label":"Database"},
                {"id":"go","type":"button","label":"Deploy"}]},
            {"id":"b","type":"group","label":"Settings","children":[
                {"id":"where","type":"choice","label":"Where?","options":["Test","Live"]}]}
        ]),
    );
    let seen = tree.revision;
    let why = tree.act(seen, "go", "press", &Value::Null).unwrap_err();
    assert!(why.contains("Choose an option"));
    applied(&mut tree, "/a", json!({"remove":["where"]}));
    let mut legacy = json!(tree);
    for element in legacy["elements"].as_object_mut().unwrap().values_mut() {
        element.as_object_mut().unwrap().remove("lost_question");
    }
    for saved in [json!(tree), legacy] {
        let mut restored: Tree = serde_json::from_value(saved).unwrap();
        restored.index();
        let why = restored.act(seen, "go", "press", &Value::Null).unwrap_err();
        assert!(why.contains("just changed"));
        let sent = restored
            .act(restored.revision, "go", "press", &Value::Null)
            .unwrap();
        assert_eq!(json!(sent.values), json!({}));

        // A new edit in the now unrelated group is harmless on either save.
        let seen = restored.revision;
        applied(
            &mut restored,
            "/a",
            json!({"set":[{"id":"note","type":"text","label":"Later","in":"b"}]}),
        );
        applied(&mut restored, "/a", json!({"remove":["note"]}));
        restored.act(seen, "go", "press", &Value::Null).unwrap();
    }
}

#[test]
fn a_press_only_depends_on_questions_in_its_own_form() {
    let tree = open(
        "/a",
        json!([
            {"id":"form","type":"group","label":"Deploy","children":[
                {"id":"a","type":"group","label":"Actions","children":[
                    {"id":"db","type":"item","label":"Database"},
                    {"id":"go","type":"button","label":"Deploy"}]},
                {"id":"b","type":"group","label":"Settings","children":[
                    {"id":"nested","type":"group","label":"Target","children":[
                        {"id":"host","type":"table","label":"Host","columns":["Name"],"select":true}]}]},
                {"id":"why","type":"input","label":"Why?","value":"Upgrade"}]},
            {"id":"other","type":"group","label":"Other","children":[
                {"id":"when","type":"input","label":"When?"}]}
        ]),
    );
    let press = |update: Value| {
        let mut edited = tree.clone();
        applied(&mut edited, "/a", update);
        edited.act(tree.revision, "go", "press", &Value::Null)
    };
    for update in [
        json!({"remove":["host"]}),
        json!({"set":[{"id":"host","select":false}]}),
        json!({"replace":[{"id":"host","type":"text","label":"Unavailable"}]}),
        json!({"set":[{"id":"host","in":"other"}]}),
        json!({"set":[{"id":"nested","in":"other"}]}),
    ] {
        let why = press(update.clone()).unwrap_err();
        assert!(why.contains("just changed"), "{update}: {why}");
    }
    let sent = press(json!({"remove":["when"]})).unwrap();
    assert_eq!(json!(sent.values), json!({"why":"Upgrade"}));
}

#[test]
fn a_press_is_compared_with_any_older_revision() {
    let busy = |tree: &mut Tree| {
        for i in 0_u32..2100 {
            let mut update = json!({"set":[{"id":format!("p{i}"),"type":"progress","label":"x","in":"staging"}]});
            if i > 0 {
                update["remove"] = json!([format!("p{}", i - 1)]);
            }
            applied(tree, "/a", update);
        }
    };
    let mut tree = deployment();
    let seen = tree.revision;
    // The names of what was removed are forgotten. That something was, is not.
    busy(&mut tree);
    assert!(tree.since(seen).is_none());
    tree.act(seen, "go", "press", &Value::Null).unwrap();
    applied(&mut tree, "/a", json!({"remove":["dry"]}));
    let late = tree.revision;
    busy(&mut tree);
    assert!(tree.act(seen, "go", "press", &Value::Null).is_err());
    tree.act(late, "go", "press", &Value::Null).unwrap();

    // An agent that writes everything again has changed nothing.
    let before = json!(tree);
    let keys = json!({"id":"other","type":"group","label":"Production","children":[
        {"id":"live","type":"item","label":"production-db"},
        {"id":"stop","type":"button","label":"Stop"}]});
    let again = json!({"remove":["other"],"set":[keys]});
    assert!(applied(&mut tree, "/a", again).is_empty());
    assert_eq!(json!(tree), before);
    tree.act(tree.revision, "stop", "press", &Value::Null)
        .unwrap();

    // A Stage from before this was kept knows only that something is gone.
    let mut saved = json!(deployment());
    for element in saved["elements"].as_object_mut().unwrap().values_mut() {
        element.as_object_mut().unwrap().remove("silenced");
    }
    saved["elements"]["stage"]["lost"] = json!(5);
    saved["revision"] = json!(9);
    let mut old: Tree = serde_json::from_value(saved).unwrap();
    old.index();
    assert!(old.act(4, "stop", "press", &Value::Null).is_err());
    old.act(5, "stop", "press", &Value::Null).unwrap();
}

#[test]
fn every_field_is_checked_at_any_depth() {
    let tree = stores();
    for (link, why) in [
        (json!({"id":"map/parser","arrow":"back"}), "to/0/arrow"),
        (json!({"id":"map/parser","arrow":null}), "to/0/arrow"),
        (json!({"id":"map/parser","label":null}), "to/0/label"),
        (json!({"id":"map/parser","label":7}), "to/0/label"),
        (json!({"id":"map/parser","dotted":"yes"}), "to/0/dotted"),
        (json!({"id":"map/parser","target":"map/db"}), "'target'"),
        (json!({"arrow":"both"}), "\"id\""),
        (json!(7), "to/0"),
    ] {
        let node = json!({"id":"map/gateway","type":"item","label":"g","to":[link]});
        let nested = json!({"id":"new","type":"graph","label":"N","children":[
            {"id":"g","type":"group","label":"G","children":[
                {"id":"deep","type":"item","label":"d","to":[link]}]}]});
        for (update, id) in [
            (
                json!({"set":[{"id":"map/gateway","to":[link]}]}),
                "map/gateway",
            ),
            (json!({"replace":[node]}), "map/gateway"),
            (json!({"set":[nested]}), "deep"),
            (json!({"replace":[nested]}), "deep"),
        ] {
            let mut copy = tree.clone();
            let error = copy.update("/a", &update).unwrap_err();
            assert!(error.contains(why) && error.contains(id), "{link}: {error}");
            assert_eq!(json!(copy), json!(tree));
        }
    }
    for (fields, why) in [
        (json!({"to":"map/parser"}), "to"),
        (json!({"status":{"a":1}}), "status"),
        (json!({"attention":"no"}), "attention"),
        (json!({"shape":"star"}), "shape"),
        (json!({"cells":["a", 1]}), "cells/1"),
    ] {
        let mut node = fields;
        node["id"] = json!("deep");
        node["type"] = json!("item");
        node["label"] = json!("d");
        let group = json!({"set":[{"id":"g","type":"group","label":"G","children":[node]}]});
        let error = tree.clone().update("/a", &group).unwrap_err();
        assert!(error.starts_with(&format!("deep: {why}")), "{error}");
    }
    for (layout, why) in [
        (json!({"rows":[["parser"],[]]}), "layout/rows/1"),
        (
            json!({"layers":[{"id":"a","label":5,"members":["parser"]}]}),
            "layout/layers/0/label",
        ),
        (json!({"spacing":0.5}), "layout/spacing"),
    ] {
        let update = json!({"set":[{"id":"map","layout":layout}]});
        let error = tree.clone().update("/a", &update).unwrap_err();
        assert!(error.contains(why), "{error}");
    }

    // Only a node can be at the end of a link, whichever of them came first.
    let mut tree = stores();
    let group = json!({"id":"map/zone","type":"group","label":"Zone","in":"map"});
    applied(&mut tree, "/a", json!({"set":[group]}));
    let link = json!({"set":[{"id":"map/gateway","to":["map/zone"]}]});
    let error = tree.update("/a", &link).unwrap_err();
    assert!(error.contains("map/zone, which is a group"), "{error}");
    let turn = json!({"replace":[{"id":"map/parser","type":"group","label":"Parser"}]});
    let error = tree.update("/a", &turn).unwrap_err();
    assert!(error.contains("map/parser, which is a group"), "{error}");
    let both = json!({"set":[{"id":"map/gateway","to":null}],"replace":turn["replace"]});
    applied(&mut tree, "/a", both);
    // Text in a link is cleaned like any other.
    let link = json!({"id":"map/events-db","label":"rows\n\u{202e}out","arrow":"both"});
    let set = json!({"set":[{"id":"map/gateway","to":[link]}]});
    applied(&mut tree, "/a", set);
    assert_eq!(
        tree.get("map/gateway").unwrap().fields["to"],
        json!([{"id":"map/events-db","label":"rows out","arrow":"both"}])
    );
}

#[test]
fn listeners_match_actions_and_can_cover_future_children() {
    let mut tree = stores();
    let check = |id: &str, events: &[&str]| {
        tree.check_listener(
            id,
            &events.iter().map(|event| (*event).to_owned()).collect(),
        )
    };
    check("map/parser", &["open"]).unwrap();
    assert_eq!(
        check("map/parser", &["open", "press"]).unwrap_err(),
        "map/parser (item) supports open"
    );
    check("map", &["focus", "open"]).unwrap();
    check("clean", &["press"]).unwrap();
    check("stores", &["press", "choose", "type", "open", "focus"]).unwrap();
    check(ROOT, &["press", "open", "closed"]).unwrap();
    assert!(check("clean", &["open"]).is_err());
    assert!(check("stores", &["closed"]).is_err());
    assert!(check("map", &["press"]).is_err());
    assert!(check("map/parser", &[]).is_err());
    assert!(
        tree.act(tree.revision, "map/parser", "press", &Value::Null)
            .is_err()
    );
    let answer = tree
        .act(tree.revision, "map/parser", "open", &Value::Null)
        .unwrap();
    assert!(
        tree.sentence("/s", &answer)
            .ends_with("open \"parser\" [map/parser]")
    );
}

#[test]
fn a_graph_says_what_its_parts_do() {
    let mut tree = stores();
    let say = json!({"set":[{"id":"map/parser","state":"busy",
        "to":[{"id":"map/events-db","state":"error"}]}]});
    let change = applied(&mut tree, "/a", say);
    assert_eq!(change.set["map/parser"]["state"], "busy");
    assert_eq!(change.set["map/parser"]["to"][0]["state"], "error");
    let clear = json!({"set":[{"id":"map/parser","state":null}]});
    let change = applied(&mut tree, "/a", clear);
    assert!(change.set["map/parser"].get("state").is_none());
    for (wrong, why) in [
        (
            json!({"state":"broken"}),
            "Use busy, attention, error, done",
        ),
        (
            json!({"to":[{"id":"map/events-db","state":"done"}]}),
            "to/0/state: Use busy, error",
        ),
    ] {
        let mut set = wrong;
        set["id"] = json!("map/parser");
        let error = tree.update("/a", &json!({"set":[set]})).unwrap_err();
        assert!(error.contains(why), "{error}");
    }
}

#[test]
fn mermaid_becomes_elements() {
    let source = "```mermaid\nflowchart TD\n\
        %% @rows edge | core\n\
        %% @size large: parser, db\n\
        %% @kind event queue: db\n\
        %% @emphasis high: parser\n\
        subgraph edge [Edge]\n gw([Gateway]) -.-> parser{\"Parse; #35;1\"}\n end\n\
        parser -->|rows| db[(Events)] & archive; db <--> cache\n\
        parser -- slow --> db\n\
        %% @layer core \"Core\": db, archive\n classDef x fill:red\n```";
    let tree = open(
        "/a",
        json!([{"id":"m","type":"graph","label":"M","graph":source}]),
    );
    let graph = tree.get("m").unwrap();
    assert_eq!(graph.text("direction"), "TD");
    assert_eq!(
        graph.fields["layout"],
        json!({"layers":[{"id":"core","label":"Core","members":["db","archive"]}],"rows":[["edge"],["core"]]})
    );
    assert_eq!(ids(&tree, "m"), ["m/edge", "m/db", "m/archive", "m/cache"]);
    assert_eq!(ids(&tree, "m/edge"), ["m/gw", "m/parser"]);
    let field = |id: &str, name: &str| {
        tree.get(id)
            .unwrap()
            .fields
            .get(name)
            .cloned()
            .unwrap_or_default()
    };
    assert_eq!(field("m/gw", "shape"), "round");
    assert_eq!(
        field("m/gw", "to"),
        json!([{"id":"m/parser","dotted":true}])
    );
    assert_eq!(field("m/parser", "label"), "Parse; #1");
    assert_eq!(field("m/parser", "size"), "large");
    assert_eq!(field("m/parser", "emphasis"), "high");
    assert_eq!(field("m/db", "size"), "large");
    assert_eq!(field("m/db", "kind"), "event queue");
    assert!(field("m/parser", "kind").is_null());
    assert!(field("m/db", "emphasis").is_null());
    assert_eq!(
        field("m/parser", "to"),
        json!([{"id":"m/db","label":"rows"},{"id":"m/archive","label":"rows"},{"id":"m/db","label":"slow"}])
    );
    assert_eq!(
        field("m/db", "to"),
        json!([{"id":"m/cache","arrow":"both"}])
    );
    for (wrong, why) in [
        ("flowchart", "Use flowchart"),
        ("flowchart LR", "at least one node"),
        ("flowchart LR\n a -> b", "Line 2 Expected an arrow"),
        ("flowchart LR\n a[open", "Unclosed label"),
        ("flowchart LR\n subgraph s\n a", "needs end"),
        ("flowchart LR\n a\n %% @hub b", "Only a node"),
        ("flowchart LR\n a\n %% @size large: b", "Unknown node b"),
        (
            "flowchart LR\n a\n %% @size large: a\n %% @size small: a",
            "Duplicate size",
        ),
        ("flowchart LR\n a\n %% @emphasis mid: a", "high or low"),
        ("flowchart LR\n a\n %% @kind : a", "such as database"),
        ("flowchart LR\n a\n %% @kind queue: b", "Unknown node b"),
        ("flowchart LR\n a --> é\n ü<-->", "Expected node ID"),
    ] {
        let elements = json!([{"id":"m","type":"graph","label":"M","graph":wrong}]);
        let error = Tree::new("/a", "x", &elements, Map::new()).unwrap_err();
        assert!(error.contains(why), "{error}");
    }
}

/// A small generator, so that a failure can be repeated from its seed.
struct Dice(u64);
impl Dice {
    fn roll(&mut self, sides: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % sides as u64) as usize
    }
}
/// What one agent knows. It only ever learns from replies.
#[derive(Default)]
struct Mind {
    base: u64,
    known: BTreeMap<String, Fields>,
}
impl Mind {
    fn hear(&mut self, news: &Value) {
        for element in news["changed"].as_array().unwrap() {
            let mut fields = element.as_object().unwrap().clone();
            fields.remove("after");
            self.known
                .insert(element["id"].as_str().unwrap().into(), fields);
        }
        for id in news["removed"].as_array().unwrap() {
            self.known.remove(id.as_str().unwrap());
        }
        self.base = news["base"].as_u64().unwrap();
    }
}

fn random_element(dice: &mut Dice, id: String, depth: usize) -> Value {
    if dice.roll(3) > 0 || depth > 2 {
        return json!({"id":id,"type":"item","label":format!("v{}", dice.roll(1000))});
    }
    let children: Vec<_> = (0..dice.roll(3))
        .map(|_| format!("e{}", dice.roll(24)))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|child| *child != id)
        .map(|child| random_element(dice, child, 3))
        .collect();
    json!({"id":id,"type":"group","label":"g","children":children})
}
fn random_update(dice: &mut Dice, mind: &Mind) -> Value {
    let mut update = json!({"base":mind.base,"set":[],"remove":[],"replace":[],"if":[]});
    for _ in 0..=dice.roll(3) {
        let id = format!("e{}", dice.roll(24));
        let other = format!("e{}", dice.roll(24));
        let push = |update: &mut Value, part: &str, value: Value| {
            update[part].as_array_mut().unwrap().push(value);
        };
        match dice.roll(12) {
            0..=4 => push(
                &mut update,
                "set",
                json!({"id":id,"status":format!("s{}", dice.roll(5))}),
            ),
            5 | 6 => {
                let mut new = random_element(dice, id, 0);
                new.as_object_mut().unwrap().remove("children");
                push(&mut update, "set", new);
            }
            7 => push(&mut update, "set", json!({"id":id,"in":other})),
            8 => push(&mut update, "set", json!({"id":id,"after":other})),
            9 => push(&mut update, "remove", json!(id)),
            10 => push(&mut update, "replace", random_element(dice, id, 0)),
            _ => push(
                &mut update,
                "if",
                json!({"id":id,"since":mind.base,"subtree":dice.roll(2) == 0}),
            ),
        }
    }
    update
}

/// Several agents edit from outdated copies. Afterwards nobody has replaced
/// something they did not know, no refused update has left a trace, and a
/// reader of the feed has the same Stage.
#[test]
fn agents_can_edit_at_the_same_time() {
    let (mut changed, mut conflicted, mut invalid) = (0, 0, 0);
    for seed in 1..=12 {
        let mut dice = Dice(seed * 7919);
        let mut tree = open("/0", json!([{"id":"e0","type":"group","label":"g"}]));
        let mut feed = tree.view().as_object().unwrap().clone();
        let mut minds: BTreeMap<String, Mind> =
            (0..4).map(|i| (format!("/{i}"), Mind::default())).collect();
        for _ in 0..500 {
            let by = format!("/{}", dice.roll(4));
            let mind = minds.get_mut(&by).unwrap();
            let update = random_update(&mut dice, mind);
            let old = tree.clone();
            let result = tree.update(&by, &update);
            let Ok(Outcome::Applied(change)) = result else {
                assert_eq!(json!(tree), json!(old));
                assert_eq!(tree.children, old.children);
                if let Ok(Outcome::Conflict(why)) = result {
                    assert!(!why.is_empty());
                    conflicted += 1;
                    mind.hear(&tree.news(&by, mind.base, 400));
                } else {
                    invalid += 1;
                }
                continue;
            };
            changed += usize::from(!change.is_empty());
            // Whatever is different now was known to whoever changed it.
            for (id, element) in &old.elements {
                let now = tree.elements.get(id);
                for (field, write) in &element.writes {
                    let was = element.fields.get(field);
                    let is = now.map(|e| e.fields.get(field));
                    if write.by == by || is == Some(was) {
                        continue;
                    }
                    let known = mind.known.get(id).map(|f| f.get(field));
                    // A condition may have covered it instead.
                    let covered = update["if"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|c| c["since"].as_u64() >= Some(write.revision));
                    assert!(
                        known == Some(was) || covered,
                        "seed {seed}: {by} {id}.{field} {update}"
                    );
                }
            }
            for (id, fields) in change.set {
                feed.insert(id, fields);
            }
            for id in change.remove {
                feed.remove(&id);
            }
            assert_eq!(Value::Object(feed.clone()), tree.view());
            assert_eq!(tree.below(ROOT).len(), tree.elements.len());
            let mut rebuilt = tree.clone();
            rebuilt.index();
            rebuilt.children.retain(|_, c| !c.is_empty());
            tree.children.retain(|_, c| !c.is_empty());
            assert_eq!(rebuilt.children, tree.children);
            // Some replies are lost or late, and then teach nothing.
            if dice.roll(3) > 0 {
                mind.hear(&tree.news(&by, mind.base, 400));
            }
        }
    }
    assert!(
        changed > 900 && conflicted > 900 && invalid > 300,
        "{changed} {conflicted} {invalid}"
    );
}

#[test]
fn no_count_is_lost() {
    let mut dice = Dice(99);
    let mut tree = open(
        "/0",
        json!([{"id":"n","type":"item","label":"n","status":"0"}]),
    );
    let mut minds: Vec<_> = (0..5).map(|_| Mind::default()).collect();
    let mut counted = 0;
    for _ in 0..4000 {
        let i = dice.roll(5);
        let (by, mind) = (format!("/{i}"), &mut minds[i]);
        let known = mind.known.get("n").and_then(|f| f["status"].as_str());
        let next = known
            .map_or(1, |n| n.parse::<u64>().unwrap() + 1)
            .to_string();
        let set = json!({"base":mind.base,"set":[{"id":"n","status":next}]});
        if let Outcome::Applied(change) = tree.update(&by, &set).unwrap() {
            counted += u64::from(!change.is_empty());
            let fields = mind.known.entry("n".into()).or_default();
            fields.insert("status".into(), json!(next));
        }
        if dice.roll(4) > 0 {
            mind.hear(&tree.news(&by, mind.base, 50_000));
        }
    }
    assert!(counted > 1000);
    assert_eq!(tree.get("n").unwrap().text("status"), counted.to_string());
}

#[test]
fn removals_are_remembered_for_a_while() {
    let mut tree = open("/a", json!([{"id":"x","type":"text","label":"x"}]));
    applied(
        &mut tree,
        "/b",
        json!({"set":[{"id":"b","type":"text","label":"b"}]}),
    );
    let old = tree.revision;
    for i in 0_u32..2100 {
        let set = json!([{"id":format!("t{i}"),"type":"text","label":"x"}]);
        let remove: Vec<_> = i
            .checked_sub(1)
            .map(|i| format!("t{i}"))
            .into_iter()
            .collect();
        applied(&mut tree, "/a", json!({"set":set,"remove":remove}));
    }
    assert!(tree.gone.len() < 2100);
    // Whoever was away for longer has to read everything again.
    assert_eq!(tree.news("/b", old, 1000)["reread"], true);
    assert!(tree.since(old).is_none());
    assert!(tree.read(&json!({"since":old}), 1000).is_err());
    assert!(tree.news("/a", old, 1000)["reread"].is_null());
    let saved: Tree = serde_json::from_value(json!(tree)).unwrap();
    assert_eq!(saved.elements, tree.elements);
}

/// One press of "clean" by the user, which `/a` will hear of.
fn pressed() -> Presses {
    let mut presses = Presses::default();
    presses.put("clean", Press::new("p1".into(), 1, ["/a".into()]));
    presses
}
fn turn(line: &str, completed: bool) -> End {
    let line = line.into();
    End::Turn {
        line,
        completed,
        waiting: None,
    }
}
fn waiting(line: &str, completed: bool, waiting: &[&str]) -> End {
    End::Turn {
        line: line.into(),
        completed,
        waiting: Some(waiting.iter().map(|w| w.to_string()).collect()),
    }
}
#[track_caller]
fn stands(presses: &Presses, state: State) {
    assert_eq!(presses.get("clean").unwrap().state(), state);
}

#[test]
fn a_press_is_held_until_somebody_who_heard_it_says_how_it_went() {
    let mut p = pressed();
    let now = |p: &Presses| p.open("/a", &turn("", true));
    // Whatever the agent does before it has heard means something else.
    assert!(!p.said("/a", "clean", Word::Done));
    assert!(!p.changed("/a", "clean"));
    p.ended("/a", &now(&p), &turn("earlier", true));
    stands(&p, State::Held);
    assert!(p.heard("/a", "p1"));
    // Somebody else changes the button. That says nothing about the press.
    assert!(!p.changed("/b", "clean"));
    stands(&p, State::Held);
    assert!(p.said("/a", "clean", Word::Failed("No space".into())));
    stands(&p, State::Failed);
    assert_eq!(p.get("clean").unwrap().reason(), Some("No space"));
    // The end of the turn does not take a word back. The agent may correct it.
    p.ended("/a", &now(&p), &turn("one", true));
    stands(&p, State::Failed);
    assert!(p.said("/a", "clean", Word::Done));
    stands(&p, State::Done);
    assert_eq!(p.get("clean").unwrap().reason(), None);
    assert!(p.forget_done() && p.is_empty());

    // Changing the pressed element is a result as well. The next change is
    // about something else.
    let mut p = pressed();
    p.heard("/a", "p1");
    assert!(p.changed("/a", "clean"));
    stands(&p, State::Done);
    assert!(p.changed("/b", "clean") && p.is_empty());
}

#[test]
fn a_press_that_nobody_speaks_for_is_unknown_and_never_guessed() {
    // The turn ended without a word.
    let mut p = pressed();
    p.heard("/a", "p1");
    let open = p.open("/a", &turn("", true));
    p.ended("/a", &open, &turn("one", true));
    stands(&p, State::Unknown);
    // A later turn can still tell.
    assert!(p.said("/a", "clean", Word::Done));
    stands(&p, State::Done);

    // It goes on after its turn, through others, until one says nothing.
    let mut p = pressed();
    p.heard("/a", "p1");
    let end = |p: &mut Presses, line: &str, completed| {
        let open = p.open("/a", &turn("", true));
        p.ended("/a", &open, &turn(line, completed));
    };
    p.said("/a", "clean", Word::Working);
    end(&mut p, "one", true);
    stands(&p, State::Held);
    // The user talks about something else in between.
    end(&mut p, "other", true);
    end(&mut p, "other", false);
    stands(&p, State::Held);
    // It no longer counts as an answer when it changes the label meanwhile.
    assert!(!p.changed("/a", "clean"));
    p.said("/a", "clean", Word::Working);
    end(&mut p, "one", true);
    stands(&p, State::Held);
    end(&mut p, "one", true);
    stands(&p, State::Unknown);

    // A stopped turn cannot go on, whatever it said.
    let mut p = pressed();
    p.heard("/a", "p1");
    p.said("/a", "clean", Word::Working);
    end(&mut p, "one", false);
    stands(&p, State::Unknown);

    // Another agent that heard it can still answer when the first has gone.
    let mut p = Presses::default();
    let both = ["/a".to_owned(), "/b".to_owned()];
    p.put("clean", Press::new("p1".into(), 1, both));
    p.heard("/a", "p1");
    p.heard("/b", "p1");
    p.ended("/a", &["p1".into()], &End::Gone);
    stands(&p, State::Held);
    p.ended("/b", &["p1".into()], &End::Gone);
    stands(&p, State::Unknown);
}

#[test]
fn a_press_is_held_for_as_long_as_its_agent_waits_for_something() {
    let end = |p: &mut Presses, how: End| {
        let open = p.open("/a", &how);
        p.ended("/a", &open, &how);
    };
    let working = || {
        let mut p = pressed();
        p.heard("/a", "p1");
        p.said("/a", "clean", Word::Working);
        p
    };
    // It says that it goes on, but there is nothing to go on with.
    let mut p = working();
    end(&mut p, waiting("one", true, &[]));
    stands(&p, State::Unknown);

    // An answer about something else changes nothing.
    let mut p = working();
    end(&mut p, waiting("one", true, &["one"]));
    end(&mut p, waiting("one", true, &["one", "other"]));
    end(&mut p, waiting("other", false, &["one"]));
    stands(&p, State::Held);
    // Another turn gets the answer that it was waiting for, and is silent.
    end(&mut p, waiting("other", true, &[]));
    stands(&p, State::Unknown);

    // A stopped turn does not go on, even if an answer is still to come.
    let mut p = working();
    end(&mut p, waiting("one", false, &["one"]));
    stands(&p, State::Unknown);
}

#[test]
fn a_turn_that_never_got_a_press_does_not_end_it() {
    // The agent is busy when the user presses, and the press goes out before
    // the end of that turn has been worked off.
    let mut p = pressed();
    let how = turn("earlier", true);
    let open = p.open("/a", &how);
    p.heard("/a", "p1");
    p.ended("/a", &open, &how);
    stands(&p, State::Held);
    // An agent that goes takes along what is on its way.
    let mut p = pressed();
    assert_eq!(p.open("/a", &End::Gone), ["p1"]);
    p.ended("/a", &["p1".into()], &End::Gone);
    stands(&p, State::Failed);

    // It never got further than the Stage itself.
    let mut p = pressed();
    assert!(p.failed("p1", "It could not be saved."));
    stands(&p, State::Failed);
    assert!(!p.any_held() && !p.failed("p2", ""));
}

#[test]
fn a_press_that_never_left_is_failed_or_taken_back() {
    // Nobody was there, the mailbox was full, or the agent ended first.
    let mut p = Presses::default();
    p.put("clean", Press::new("p1".into(), 1, []));
    stands(&p, State::Failed);
    assert!(p.get("clean").unwrap().reason().is_some());
    let mut p = pressed();
    p.heard("/a", "p1");
    p.refused("/a", "p1");
    stands(&p, State::Failed);
    let mut p = pressed();
    p.ended("/a", &["p1".into()], &End::Gone);
    stands(&p, State::Failed);

    // The user removes the prompt that would have told of it.
    let mut p = pressed();
    assert!(p.withdrawn("/a", "p1") && p.is_empty());
    let mut p = pressed();
    p.heard("/a", "p1");
    assert!(!p.withdrawn("/a", "p1"));

    // After a restart nobody knows. A prompt that goes out late is heard.
    let mut p = pressed();
    p.restarted();
    let mut p: Presses = serde_json::from_value(json!(p)).unwrap();
    stands(&p, State::Unknown);
    p.heard("/a", "p1");
    stands(&p, State::Held);

    // The end of a turn belongs to the presses it had, not to a newer one.
    let mut p = pressed();
    p.heard("/a", "p1");
    let old = p.open("/a", &turn("", true));
    p.put("clean", Press::new("p2".into(), 2, ["/a".into()]));
    p.heard("/a", "p2");
    p.ended("/a", &old, &turn("one", true));
    stands(&p, State::Held);
}

#[test]
fn a_word_about_a_press_is_no_field_and_clashes_with_nobody() {
    let mut tree = stores();
    let before = json!(tree);
    let change = applied(
        &mut tree,
        "/b",
        json!({"set":[{"id":"clean","press":"failed","reason":"No\nspace"}]}),
    );
    assert!(change.is_empty());
    assert_eq!(
        change.said,
        [("clean".into(), Word::Failed("No space".into()))]
    );
    assert_eq!(json!(tree), before);
    for (patch, why) in [
        (
            json!({"id":"clean","press":"ok"}),
            "working, done or failed",
        ),
        (json!({"id":"clean","press":"failed"}), "Say why"),
    ] {
        let error = tree.update("/a", &json!({"set":[patch]})).unwrap_err();
        assert!(error.contains(why), "{error}");
    }
    // The Send that a screen adds stands for what it sends.
    assert_eq!(tree.face(ROOT), None);
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"why","type":"input","label":"Why?"}]}),
    );
    let asked = tree.face(ROOT);
    let label = json!({"set":[{"id":"why","label":"Why now?"}]});
    applied(&mut tree, "/a", label);
    assert!(asked.is_some() && tree.face(ROOT) != asked);
}

#[test]
fn progress_counts_steps() {
    let mut tree = open(
        "/a",
        json!([{"id":"p","type":"progress","label":"Move","done":0,"total":3}]),
    );
    applied(
        &mut tree,
        "/a",
        json!({"set":[{"id":"p","done":2,"running":true,"failed":null}]}),
    );
    for (patch, why) in [
        (json!({"id":"p","done":4}), "fewer steps"),
        (json!({"id":"p","done":1.5}), "integer"),
        (json!({"id":"p","total":0}), "minimum of 1"),
        (json!({"id":"p","running":"yes"}), "boolean"),
    ] {
        let error = tree.update("/a", &json!({"set":[patch]})).unwrap_err();
        assert!(error.contains(why), "{error}");
    }
}
