//! Offline contract only. The release digest identifies bytes, not porting rights.
pub const SHA256: &str = "8f40cb3f39d19ea514fc659af2d30e8dbeb6aa9a7a3a21dd60e054ebd6cc2d6e";
pub trait Catalog {
    fn categories(&self) -> Vec<(&str, &str)>;
    fn list(&self, category: &str, cursor: String) -> Vec<String>;
    fn search(&self, query: &str, cursor: String) -> Vec<String>;
    fn detail(&self, id: &str) -> Vec<Vec<(&str, bool)>>;
    fn resolve(&self, id: &str, episode: &str) -> Vec<(&str, &str)>;
}
pub struct Adapter<T>(pub T);
impl<T: Catalog> Adapter<T> {
    pub fn categories(&self) -> Vec<(&str, &str)> {
        self.0
            .categories()
            .into_iter()
            .map(|(id, label)| (if id == "explore" { "all" } else { id }, label))
            .collect()
    }
    pub fn list(&self, category: &str, q: &str, page: u32) -> Vec<String> {
        if q.trim().is_empty() {
            self.0.list(
                if category == "all" {
                    "explore"
                } else {
                    category
                },
                page.to_string(),
            )
        } else {
            self.0.search(q.trim(), page.to_string())
        }
    }
    pub fn detail(&self, id: &str) -> Vec<&str> {
        self.0
            .detail(id)
            .into_iter()
            .next()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(ep, locked)| (!locked).then_some(ep))
            .collect()
    }
    pub fn play(&self, id: &str, ep: usize) -> Option<(&str, bool)> {
        let target = *self.detail(id).get(ep.checked_sub(1)?)?;
        self.0
            .resolve(id, target)
            .into_iter()
            .find(|(format, url)| *format == "hls" && url.starts_with("https://"))
            .map(|(_, url)| (url, true))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    struct Mock;
    impl Catalog for Mock {
        fn categories(&self) -> Vec<(&str, &str)> {
            vec![("explore", "Demo")]
        }
        fn list(&self, c: &str, page: String) -> Vec<String> {
            vec![c.into(), page]
        }
        fn search(&self, q: &str, page: String) -> Vec<String> {
            vec![q.into(), page]
        }
        fn detail(&self, _: &str) -> Vec<Vec<(&str, bool)>> {
            vec![vec![("a", true), ("b", false)]]
        }
        fn resolve(&self, id: &str, ep: &str) -> Vec<(&str, &str)> {
            assert_eq!((id, ep), ("demo", "b"));
            vec![
                ("hls", "http://example.invalid"),
                ("hls", "https://example.invalid/test"),
            ]
        }
    }
    #[test]
    fn contract() {
        let a = Adapter(Mock);
        assert_eq!(a.categories()[0].0, "all");
        assert_eq!(a.list("all", "", 1), ["explore", "1"]);
        assert_eq!(a.list("all", " demo ", 2), ["demo", "2"]);
        assert_eq!(a.detail("demo"), ["b"]);
        assert_eq!(a.play("demo", 0), None);
        assert_eq!(a.play("demo", 2), None);
        assert_eq!(
            a.play("demo", 1),
            Some(("https://example.invalid/test", true))
        );
    }
}
use sha2::{Digest, Sha256};
pub fn matches_release(bytes: &[u8]) -> bool {
    Sha256::digest(bytes)
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect::<String>()
        == SHA256
}
#[test]
fn reject_unknown() {
    assert!(!matches_release(b"unreviewed"));
}
