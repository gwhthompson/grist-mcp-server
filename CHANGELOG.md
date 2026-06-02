# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Trimmed the MCP surface to a focused, typed tool set; removed the legacy records/schema/pages/SQL/help tools in favor of validated primitives.
- Made project metadata honest: added an Apache-2.0 `LICENSE` and a `NOTICE` attributing the vendored grist-core sources, and made the advertised tool count generated from `ALL_TOOLS` so it can no longer drift across `package.json`, `manifest.json`, `server.json`, and `README`.

### Note

- Releases 2.0.1–2.0.38 shipped without individual changelog entries during the rebuild; this section consolidates that range.

## [2.0.0] - 2025-12-17

Major release consolidating tools for better usability.

### Changed

- Consolidated 22 tools into 11 focused tools
- `grist_manage_records` replaces separate add/update/delete/upsert tools
- `grist_manage_schema` replaces separate table/column management tools
- Improved error messages and validation

### Added

- `visible_fields` and `link_widgets` operations
- MCP compliance improvements

## [1.0.0] - 2025-11-27

Initial public release.

### Features

- 22 tools for Grist document, table, record, page, and webhook management
- SQL query support with JOINs and aggregations
- Summary table creation for analytics
- Conditional formatting rules
- Widget configuration and page building
- Progressive disclosure pattern for efficient context usage
- Comprehensive `grist_help` tool for on-demand documentation
