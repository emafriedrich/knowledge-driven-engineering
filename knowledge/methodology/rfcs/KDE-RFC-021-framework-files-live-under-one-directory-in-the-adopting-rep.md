---
id: KDE-RFC-021
title: Framework files live under one configurable directory, set in kde.json
status: accepted
created: 2026-12-12
updated: 2026-12-12
authors: [emafriedrich]
drafted_by: agent
approved_by: [emafriedrich]
motivated_by: "Field report, 2026-12-12: installing KDE into a four-entry static site added three top-level directories (knowledge/, tools/, templates/); the adopter asked to put them under one directory and only knowledge/ can move (DR-021)"
scope: [methodology]
tags: [rfc, tooling, installer, configuration]
depends_on: [DR-011, DR-021]
related: [KDE-RFC-010, DR-005, DR-017]
---

# RFC: Framework files live under one configurable directory, set in kde.json

## Summary

A fresh install puts everything the framework adds under one directory, `kde/` by default: `kde/knowledge/`, `kde/tools/` and `kde/templates/`. Where these live, and the few other settings an adopter may need to change, are read from a `kde.json` file at the repository root. Repositories installed with the current root layout keep working unchanged on every later version.

## Problem

A fresh install adds `knowledge/`, `tools/` and `templates/` to the repository root. In a large codebase that goes unnoticed. In a small one it dominates: the field report behind this RFC is a static site whose root held `app/`, `scripts/` and `README.md`; after the install the root had three more directories, two of them framework internals that nobody on the project edits. The adopter's words: the scattered folders are "bastante molestas" (quite annoying).

DR-021 made the knowledge directory configurable, through a `kde.knowledge` key in `package.json`. `tools/` and `templates/` are not configurable. Their location is spelled out in:

- `tools/knowledge.mts`, which resolves templates as `join(root, 'templates', …)` and names `tools/backfill-protocol.md` in its messages and backfill state files;
- `install.sh`, which copies into `tools/` and `templates/` and detects an existing install by looking for `tools/knowledge-check.mts`;
- the generated `.github/workflows/kde.yml`, the hook entries in `.claude/settings.json` and the `package.json` scripts, which call `tools/*.mts`;
- the framework-owned section of `AGENTS.md`, which points agents at `tools/backfill-protocol.md`.

Moving the directories by hand breaks the next `install.sh --upgrade`: it does not find the install, copies a second set of tools to the root, and leaves the moved copies stale.

Other values are also fixed in code although some adopters need different ones: the drift gate compares against `origin/main` unless `DRIFT_BASE_REF` is set in CI, and the ID prefix can only be set per command (`--prefix`), which is how framework and project IDs came to collide in the first field adoption.

## Proposal

### One directory

- A fresh install creates `kde/` with `knowledge/`, `tools/` and `templates/` inside. The name is the default, not a requirement: `KDE_DIR=<path>` on a fresh install chooses another one.
- The files that tools outside KDE must find stay where those tools look: `AGENTS.md`, `package.json` scripts, `.github/workflows/kde.yml` and the hook entries in `.claude/settings.json`. The installer writes them with the resolved paths.

### kde.json

- The installer writes `kde.json` at the repository root. It is adopter-owned (DR-011): the installer creates it once and never rewrites it.
- First version of the file:

  ```json
  {
    "dir": "kde",
    "idPrefix": "EV",
    "baseBranch": "main"
  }
  ```

  `idPrefix` and `baseBranch` are explained below. `dir` is the base. `knowledge`, `tools` and `templates` default to `<dir>/knowledge`, `<dir>/tools` and `<dir>/templates`; each can be set on its own when one of them must live elsewhere, for example `"knowledge": "docs/knowledge"`. Most repositories never set the three paths.
- Settings beyond paths in the first version:
  - `idPrefix`: the prefix `new` puts on every ID in this repository (`"EV"` gives `EV-DR-001`), replacing a per-command `--prefix` that people forget. A fresh install fills it in from the project's name: the `name` in `package.json` if there is one, otherwise the repository directory. A multi-word name gives its initials (`entre-versiculos` gives `EV`, `posadas-delivery` gives `PD`). A single word gives its first three letters (`marketplace` gives `MAR`). The installer writes the result into `kde.json`, so it is visible, the adopter can replace it, and it does not change if the directory is renamed later. A repository without `kde.json` gets no prefix, as today, so the IDs it already has keep their form.
  - `baseBranch`: the branch the drift gate compares against, replacing the `origin/main` default for repositories that use another name. The installer fills it in from the repository's default branch when git can tell (`origin/HEAD`), and `main` otherwise. In CI, `DRIFT_BASE_REF` still overrides it.
- Other values stay fixed until an adopter needs to change them, such as the 30-day agent-draft expiry and the directories the validator skips.
- `kde.json` replaces the `package.json` `kde` key of DR-021 as the place to configure. The tools still read that key when `kde.json` is absent, so a v0.9.0 install keeps its configuration.

### Existing repositories

- A repository with no `kde.json` and tools at `tools/knowledge-check.mts` is the root layout: `dir` is `.`, so knowledge, tools and templates stay where they are. This layout is supported by every later version, and `--upgrade` refreshes it in place. Nothing moves unless the adopter moves it.
- An adopter who wants the new layout moves the directories with `git mv`, writes `kde.json`, and runs `install.sh --upgrade`, which rewrites the workflow, hooks, scripts and `AGENTS.md` section with the new paths. The adopter guide documents these steps; there is no migration command.

### Order with RFC-010

KDE-RFC-010 (tools as an npm package) is decided first. If tools leave the repository, the `tools` setting and `kde/tools/` are dropped from this proposal, and `kde/` holds knowledge and templates only.

## Alternatives

- **Keep the layout.** No work. Small repositories pay the clutter, and adopters who move the directories by hand break their upgrade path.
- **Configure in `package.json`, as DR-021 does.** No new file. But `package.json` exists only because the tools run on Node; configuration there reads as a Node concern to teams whose project is Python or Go, and a dedicated file is where an adopter looks first.
- **Put tools and templates inside the knowledge directory.** One directory with no setting, but the validator, the manifests and the drift gate would walk framework code as if it were knowledge, and DR-005 organises that directory by domain, not by owner.
- **A hidden `.kde/` directory.** DR-021 refuses dot-directories for knowledge because it must stay reviewable in pull requests, so knowledge would remain a second, visible directory.
- **A migration command (`--upgrade --relocate`).** It saves three documented steps, at the cost of a mechanism that moves files in someone else's repository. Not proposed.

## Open Questions

Resolved by emafriedrich on 2026-12-12:

1. Name: `kde/`, configurable. Adopted above.
2. Knowledge on a fresh install: inside, at `kde/knowledge`. Adopted above.
3. Existing repositories: supported on later versions without moving; configuration lives in a `kde.json` file. Adopted above.
4. One setting or several: `dir` is the base and the three paths derive from it, each overridable. Adopted above.
5. Order with RFC-010: RFC-010 is decided first. Adopted above.
6. Settings beyond paths: `idPrefix`, generated from the project's name by default and replaceable by the adopter, and `baseBranch`. Adopted above.

None left open.

## Outcome

Pending review.
