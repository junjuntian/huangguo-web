use super::{V, string};
use regex::{Regex, RegexBuilder};
use std::sync::OnceLock;
type Rules = Vec<Vec<(Regex, i64)>>;
fn data() -> &'static Rules {
    static DATA: OnceLock<Rules> = OnceLock::new();
    DATA.get_or_init(|| {
        let raw: V = serde_json::from_str(include_str!("rule_score_data.json")).expect("rule data");
        [
            "STUDIO_RULES",
            "FACE_KEYWORDS",
            "BODY_KEYWORDS",
            "NEGATIVE_KEYWORDS",
        ]
        .iter()
        .map(|key| {
            raw[*key]
                .as_array()
                .expect("rule group")
                .iter()
                .map(|row| {
                    let pattern = string(&row["pattern"])
                        .replace(r"\b", r"(?-u:\b)")
                        .replace(r"\d", "[0-9]");
                    let re = RegexBuilder::new(&pattern)
                        .case_insensitive(row["insensitive"].as_bool().unwrap_or(false))
                        .build()
                        .expect("rule regex");
                    (re, row["value"].as_i64().expect("rule value"))
                })
                .collect()
        })
        .collect()
    })
}
fn norm(v: &V) -> String {
    string(v).trim().to_lowercase()
}
pub fn score(item: &V, actor_rules: &V) -> i64 {
    let title = string(&item["title"]);
    let tags = item["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .map(string)
        .collect::<Vec<_>>()
        .join(" ");
    let text = format!("{title}\n{tags}");
    let studio = format!("{text}\n{}", string(&item["studio"]));
    let rules = data();
    let mut score = 50;
    if let Some((_, n)) = rules[0].iter().find(|(r, _)| r.is_match(&studio)) {
        score += n;
    }
    let face: i64 = rules[1]
        .iter()
        .filter(|(r, _)| r.is_match(&text))
        .map(|(_, n)| n)
        .sum();
    let body: i64 = rules[2]
        .iter()
        .filter(|(r, _)| r.is_match(&text))
        .map(|(_, n)| n)
        .sum();
    score += face.min(24) + body.min(14);
    score -= rules[3]
        .iter()
        .filter(|(r, _)| r.is_match(&text))
        .map(|(_, n)| n)
        .sum::<i64>();
    let pixels = item["pixels"]
        .as_f64()
        .or_else(|| string(&item["pixels"]).parse().ok())
        .unwrap_or(0.0);
    if pixels >= 1080.0 {
        score += 20;
    } else if pixels >= 720.0 {
        score += 10;
    }
    let alive = item["lines"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|l| l["alive"] != false)
        .count();
    if alive >= 2 {
        score += 6;
    }
    let actor = if string(&item["actor"]).is_empty() {
        norm(&item["author"])
    } else {
        norm(&item["actor"])
    };
    if !actor.is_empty() {
        let title_lower = title.to_lowercase();
        let boosted = actor_rules["boosted"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|v| {
                let a = norm(v);
                !a.is_empty() && (a == actor || title_lower.contains(a.as_str()))
            });
        let blocked = actor_rules["blocked"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|v| {
                let a = norm(v);
                !a.is_empty() && a == actor
            });
        if boosted {
            score += 25;
        }
        if blocked {
            score -= 80;
        }
    }
    score.max(0)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn node_fixtures() {
        let cases: V = serde_json::from_str(include_str!("rule_score_cases.json")).unwrap();
        for c in cases.as_array().unwrap() {
            assert_eq!(
                score(&c["item"], &c["rules"]),
                c["expected"].as_i64().unwrap(),
                "{c}"
            );
        }
    }
}
