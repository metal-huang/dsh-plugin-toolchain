# Security Policy

## Scope & Threat Model

`dsh-plugin-toolchain` is an engineering, pre-install security auditing, software state-isolation, and E2E/benchmarking toolchain for **DeepSeek Harness (DSH) JavaScript/TypeScript plugins**.

- **Zero-execution auditing (`audit`)**: `dsh-plugin-publish-check` downloads and unpacks tarballs in pure Node without executing `preinstall` / `install` / `postinstall` / `prepare` scripts, guards against zip-slip / symlink escape, inspects file magic bytes, and optionally scans transitive dependency install hooks.
- **Read-only host tools (`dsh-plugin-toolchain`)**: All 5 bundled Agent tools are strictly read-only and never write to or delete user files.
- **Software state isolation boundary (`dsh-isolated-env`)**: `dsh-isolated-env` separates `DSH_HOME`, profiles, workspaces, and ports to avoid touching real `~/.dsh`, but does **not** restrict OS privileges of loaded Host plugin code. Use Windows Sandbox or a disposable cloud VM when running untrusted plugins dynamically.

## Supported Versions

Only the latest published minor/patch versions of each package on npm receive security fixes.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as tarball extraction escapes, secret-redaction bypasses in `dsh-plugin-repro`, or unsafe cleanup paths in `dsh-isolated-env`).

Instead, report privately via [GitHub Security Advisories](https://github.com/metal-huang/dsh-plugin-toolchain/security/advisories/new) with:

1. The affected package name(s) and version(s).
2. A minimal reproduction case or proof of concept.
3. Expected vs. actual security boundary behavior.

We aim to acknowledge reports within 72 hours and coordinate a fix and release before public disclosure.
