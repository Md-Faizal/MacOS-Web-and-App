# macOS Web Shell Backend Modules

This directory contains Express modules that are **specific to the `apps/web-desktop/` macOS-style browser shell**, separated from core business domains in `../departments/` and shared persistence/calculation logic in `../core/`.

## Modules

- `desktop/` — Desktop window/state routes and widget integrations (clock, weather, quick notes, reminders) used by the browser desktop shell.
- `wallpaper-content/` — Built-in, marketplace, and custom wallpaper upload/storage/thumbnail management.

## Boundary Rule

Core business logic (billing, invoices, payments, orders, inventory, contacts, compliance, analytics, auth) belongs in `../core/` or `../departments/`, never here. Non-desktop clients (`apps/zentra`, `apps/customer-portal`, `apps/android`) should not depend on `shell-macos/`.
