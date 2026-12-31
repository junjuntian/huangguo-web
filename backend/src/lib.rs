pub mod yeguo;
pub fn distance(a: [u8; 32], b: [u8; 32]) -> u32 {
    a.iter().zip(b).map(|(x, y)| (x ^ y).count_ones()).sum()
}
pub fn same(a: [[u8; 32]; 2], b: [[u8; 32]; 2], delta: f64) -> bool {
    delta.abs() <= 1.5
        && [a, b].iter().all(|p| distance(p[0], p[1]) >= 25)
        && (0..2).all(|i| distance(a[i], b[i]) <= 16)
}
pub fn selected(durations: &[f64]) -> [usize; 2] {
    let total: f64 = durations.iter().sum();
    [0.35, 0.65].map(|point| {
        let mut end = 0.;
        durations
            .iter()
            .position(|d| {
                end += d;
                end >= total * point
            })
            .unwrap()
    })
}
