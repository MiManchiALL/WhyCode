fn main() {
    // MinGW's linker otherwise strips Neon's linkme registration and exports an empty object.
    if std::env::var("TARGET").unwrap().ends_with("-windows-gnu") {
        println!("cargo:rustc-cdylib-link-arg=-Wl,--no-gc-sections");
    }
}
