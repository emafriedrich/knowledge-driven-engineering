---
id: DR-022
title: Framework files live under one directory configured in kde.json
status: accepted
created: 2026-12-12
updated: 2026-12-12
authors: [emafriedrich]
drafted_by: agent
approved_by: [emafriedrich]
scope: [methodology]
tags: [decision]
depends_on: [KDE-RFC-021, DR-011]
related: [DR-021, DR-005, DR-017, KDE-RFC-010]
supersedes: []
superseded_by: []
---

# DR-022: Framework files live under one directory configured in kde.json

## Context

KDE-RFC-021 records the field report: an install into a small repository added `knowledge/`, `tools/` and `templates/` to its root, and only the knowledge directory could move (DR-021). Its open questions were answered by emafriedrich on 2026-12-12, and the RFC was merged in PR #20.

The RFC put KDE-RFC-010 (tools as an npm package) first. The maintainer chose to implement this decision before RFC-010 is decided, because the adopting repository that reported the problem needs the layout now. Nothing here blocks RFC-010.

## Decision

1. A fresh install puts everything it adds under one directory, `kde/` by default: `kde/knowledge/`, `kde/tools/`, `kde/templates/`. `KDE_DIR` on a fresh install chooses another one.
2. `kde.json` at the repository root holds the configuration. The installer writes it once, and it is adopter-owned from then on (DR-011). Keys:
   - `dir`: the base directory. Without it, the base is the repository root.
   - `knowledge`, `tools`, `templates`: each defaults to `<dir>/<name>` and can be set on its own.
   - `idPrefix`: put in front of the type prefix for every new ID in a domain that has no IDs of that type yet (`EV-DR-001`). A domain that already numbers its documents keeps its own prefix. The installer derives it from the `name` in `package.json`, or else from the directory name: the initials of a multi-word name, or the first three letters of a single word, in uppercase.
   - `baseBranch`: the branch the drift gate compares against when `DRIFT_BASE_REF` is not set. The installer reads it from `origin/HEAD`, or writes `main`.
3. Every path is a relative directory inside the repository with no dot-segments, as DR-021 requires for knowledge.
4. A repository without `kde.json` runs the root layout of v0.9.0 and earlier: `tools/` and `templates/` at the root, knowledge from `package.json` `kde.knowledge` or `knowledge/`. Every later release supports it, and the installer refreshes it in place without moving anything.
5. Moving a root-layout repository into `kde/` is a manual move documented in ADOPTING.md: `git mv`, `kde.json`, then `install.sh --upgrade`, which rewrites the scripts, the workflow, the KDE hook entries and the `AGENTS.md` section with the new paths. No migration command.

## Consequences

An install adds one directory and one file to the repository root, plus the files other tools look for at the root (`AGENTS.md`, `package.json`, `.github/workflows/kde.yml`, `.claude/settings.json`).

The installer now replaces KDE hook entries that point at an old tools path, on `--upgrade` only. Without the flag it reports them as stale, like any framework-owned file.

`package.json` `kde.knowledge` (DR-021, still a draft) remains a fallback read only when `kde.json` is absent. New installs never write it.

If KDE-RFC-010 is accepted, the tools leave the repository: the `tools` key and `kde/tools/` go away, and `kde/` keeps the knowledge and the templates.

Released as 0.10.0.

## Supersession

None.
