//! Stands in for the shell in the CI job's test installers. It runs for as many seconds as it is told, so that a test
//! can install over a program that runs.
fn main() {
    let seconds = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    std::thread::sleep(std::time::Duration::from_secs(seconds));
}
