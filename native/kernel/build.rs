use std::fs;

fn main() {
    println!("cargo:rerun-if-changed=../Cargo.lock");
    let lock = fs::read_to_string("../Cargo.lock").expect("read workspace Cargo.lock");
    let package = lock
        .split("[[package]]")
        .find(|p| p.lines().any(|l| l == "name = \"rh-cordis\""))
        .expect("locked rh-cordis dependency");
    let version = package
        .lines()
        .find_map(|l| l.strip_prefix("version = \"")?.strip_suffix('"'))
        .expect("locked rh-cordis version");
    println!("cargo:rustc-env=RH_CORDIS_VERSION={version}");
}
