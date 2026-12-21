use std::{
    env,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const RELEASE_SOURCE_CHECKS: &[&str] = &[
    "scripts/check-filesystem-input-policy.mjs",
    "scripts/check-jsx-text-escapes.mjs",
    "scripts/check-path-display-graphemes.mjs",
];
const RUST_ONLY_RELEASE_ENV: &str = "AGENTS_UI_RUST_ONLY_RELEASE";

fn native_canvas() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("unsupported macOS architecture {other}"),
    };
    let deployment = env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "11.0".into());
    println!("cargo:rerun-if-changed=src/native_canvas/host.m");
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    let object = output.join("native_canvas.o");
    let status = Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang",
            "-arch",
            arch,
            "-fobjc-arc",
            "-fblocks",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror=return-type",
            "-c",
            "src/native_canvas/host.m",
            "-o",
        ])
        .arg(&object)
        .arg(format!("-mmacosx-version-min={deployment}"))
        .status()
        .expect("launch Apple clang");
    assert!(status.success(), "native canvas host compilation failed");
    println!("cargo:rustc-link-arg={}", object.display());
    // Rust links with -nodefaultlibs. Clang's @available checks in host.m
    // need the matching compiler-rt builtins even when release dead stripping
    // removes every other reference. Resolve them with the same SDK and arch.
    let runtime = Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang",
            "-arch",
            arch,
            "-print-file-name=libclang_rt.osx.a",
        ])
        .output()
        .expect("locate Apple clang runtime");
    let path = std::str::from_utf8(&runtime.stdout).unwrap().trim();
    assert!(
        runtime.status.success() && Path::new(path).is_absolute() && Path::new(path).is_file(),
        "Apple clang runtime is unavailable for {arch}"
    );
    println!("cargo:rustc-link-arg={path}");
    for framework in [
        "AppKit",
        "Metal",
        "QuartzCore",
        "CoreText",
        "CoreGraphics",
        "ImageIO",
        "WebKit",
    ] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}

fn run_release_source_check(repository_root: &Path, relative_script: &str) {
    let script = repository_root.join(relative_script);
    let status = Command::new("node")
        .arg(&script)
        .current_dir(repository_root)
        .status()
        .unwrap_or_else(|error| {
            panic!(
                "failed to run release source check {}: {error}",
                script.display()
            )
        });
    assert!(
        status.success(),
        "release source check failed: {}",
        script.display()
    );
}

fn release_source_check_prerequisite_error(repository_root: &Path) -> Option<String> {
    if !repository_root.join("node_modules/typescript").is_dir() {
        return Some("the frontend TypeScript dependency is not installed".to_string());
    }

    match Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
    {
        Ok(status) if status.success() => None,
        Ok(status) => Some(format!("Node exited with status {status}")),
        Err(error) => Some(format!("Node is unavailable: {error}")),
    }
}

fn main() {
    let manifest_dir = PathBuf::from(
        env::var_os("CARGO_MANIFEST_DIR").expect("Cargo must provide CARGO_MANIFEST_DIR"),
    );
    let repository_root = manifest_dir
        .parent()
        .expect("src-tauri must have a repository parent");

    println!("cargo:rerun-if-changed=../src");
    println!("cargo:rerun-if-changed=../node_modules/typescript/lib/typescript.js");
    println!("cargo:rerun-if-env-changed=PATH");
    println!("cargo:rerun-if-env-changed={RUST_ONLY_RELEASE_ENV}");
    for script in RELEASE_SOURCE_CHECKS {
        println!("cargo:rerun-if-changed=../{script}");
    }

    // Debug Cargo checks/tests remain Rust-only. Every release build fails
    // closed unless the frontend source contracts run successfully. A caller
    // that deliberately needs only the Rust binary may opt out explicitly;
    // packaging must never infer that intent merely from missing tooling.
    if env::var("PROFILE").as_deref() == Ok("release") {
        if env::var(RUST_ONLY_RELEASE_ENV).as_deref() == Ok("1") {
            println!(
                "cargo:warning=frontend release source checks explicitly skipped by {RUST_ONLY_RELEASE_ENV}=1"
            );
        } else if let Some(error) = release_source_check_prerequisite_error(repository_root) {
            panic!(
                "release source checks require Node and installed frontend dependencies: {error}. Set {RUST_ONLY_RELEASE_ENV}=1 only for a deliberate Rust-only release"
            );
        } else {
            for script in RELEASE_SOURCE_CHECKS {
                run_release_source_check(repository_root, script);
            }
        }
    }

    native_canvas();
    tauri_build::build()
}
