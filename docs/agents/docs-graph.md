# Docs graph: which page leads to which

<!-- Written by docs/tools/code-graph.cjs --write. Do not edit by hand: run it again. -->

A picture taken at commit 89bdca203 of 2026-12-30, or at the change right after it. The tree moves on and this page does not: before you change a file, ask the tool, which reads the tree as it is.

To find the section that answers a question, do not walk this graph: `bun docs/tools/docs-find.cjs <words of the question>` prints the sections that match it best, and `--outline <doc>` prints a page's headings.

## From CLAUDE.md to the rule files and their parts

```mermaid
flowchart LR
  nCLAUDE_md(["CLAUDE.md"])
  nCLAUDE_md --> n_claude_rules_access_md["rules/access.md"]
  nCLAUDE_md --> n_claude_rules_accounting_md["rules/accounting.md"]
  nCLAUDE_md --> n_claude_rules_deployment_md["rules/deployment.md"]
  nCLAUDE_md --> n_claude_rules_files_md["rules/files.md"]
  nCLAUDE_md --> n_claude_rules_fiscal_md["rules/fiscal.md"]
  nCLAUDE_md --> n_claude_rules_invoicing_md["rules/invoicing.md"]
  nCLAUDE_md --> n_claude_rules_nodes_md["rules/nodes.md"]
  nCLAUDE_md --> n_claude_rules_platform_md["rules/platform.md"]
  nCLAUDE_md --> n_claude_rules_platform_agent_files_md["rules/platform/agent-files.md"]
  nCLAUDE_md --> n_claude_rules_platform_environment_md["rules/platform/environment.md"]
  nCLAUDE_md --> n_claude_rules_platform_home_writes_md["rules/platform/home-writes.md"]
  nCLAUDE_md --> n_claude_rules_platform_server_md["rules/platform/server.md"]
  nCLAUDE_md --> n_claude_rules_platform_tenancy_md["rules/platform/tenancy.md"]
  nCLAUDE_md --> n_claude_rules_platform_testing_md["rules/platform/testing.md"]
  nCLAUDE_md --> n_claude_rules_reporting_md["rules/reporting.md"]
  nCLAUDE_md --> n_claude_rules_warehouse_md["rules/warehouse.md"]
  nCLAUDE_md --> n_claude_rules_web_app_md["rules/web-app.md"]
  nCLAUDE_md --> ndocs_agents_architecture_md["agents/architecture.md"]
  nCLAUDE_md --> ndocs_agents_code_graph_md["agents/code-graph.md"]
  nCLAUDE_md --> ndocs_agents_commands_md["agents/commands.md"]
  nCLAUDE_md --> ndocs_agents_issue_workflow_md["agents/issue-workflow.md"]
  n_claude_rules_access_md --> n_claude_rules_access_address_proof_md["rules/access/address-proof.md"]
  n_claude_rules_access_md --> n_claude_rules_access_linked_member_invitations_md["rules/access/linked-member-invitations.md"]
  n_claude_rules_accounting_md --> n_claude_rules_accounting_books_home_md["rules/accounting/books-home.md"]
  n_claude_rules_files_md --> n_claude_rules_files_backups_md["rules/files/backups.md"]
  n_claude_rules_fiscal_md --> n_claude_rules_fiscal_cash_register_md["rules/fiscal/cash-register.md"]
  n_claude_rules_fiscal_md --> n_claude_rules_fiscal_devices_md["rules/fiscal/devices.md"]
  n_claude_rules_fiscal_md --> n_claude_rules_fiscal_payment_receipts_md["rules/fiscal/payment-receipts.md"]
  n_claude_rules_fiscal_md --> n_claude_rules_fiscal_second_receipt_md["rules/fiscal/second-receipt.md"]
  n_claude_rules_fiscal_md --> n_claude_rules_fiscal_session_auto_close_md["rules/fiscal/session-auto-close.md"]
  n_claude_rules_fiscal_md --> n_claude_rules_fiscal_till_pages_md["rules/fiscal/till-pages.md"]
  n_claude_rules_invoicing_md --> n_claude_rules_invoicing_cash_sales_md["rules/invoicing/cash-sales.md"]
  n_claude_rules_invoicing_md --> n_claude_rules_invoicing_contact_ledger_md["rules/invoicing/contact-ledger.md"]
  n_claude_rules_invoicing_md --> n_claude_rules_invoicing_document_form_md["rules/invoicing/document-form.md"]
  n_claude_rules_invoicing_md --> n_claude_rules_invoicing_email_md["rules/invoicing/email.md"]
  n_claude_rules_invoicing_md --> n_claude_rules_invoicing_numbering_md["rules/invoicing/numbering.md"]
  n_claude_rules_invoicing_md --> n_claude_rules_invoicing_prints_md["rules/invoicing/prints.md"]
  n_claude_rules_invoicing_md --> n_claude_rules_invoicing_stock_links_md["rules/invoicing/stock-links.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_closing_shell_md["rules/nodes/closing-shell.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_homes_moves_md["rules/nodes/homes-moves.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_lan_ca_md["rules/nodes/lan-ca.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_macos_md["rules/nodes/macos.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_master_services_md["rules/nodes/master-services.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_mirror_md["rules/nodes/mirror.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_packages_md["rules/nodes/packages.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_recovery_md["rules/nodes/recovery.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_standby_md["rules/nodes/standby.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_start_install_md["rules/nodes/start-install.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_supervisor_md["rules/nodes/supervisor.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_the_turn_md["rules/nodes/the-turn.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_way_back_asked_md["rules/nodes/way-back-asked.md"]
  n_claude_rules_nodes_md --> n_claude_rules_nodes_way_back_shell_md["rules/nodes/way-back-shell.md"]
  n_claude_rules_platform_md --> n_claude_rules_platform_agent_files_md["rules/platform/agent-files.md"]
  n_claude_rules_platform_md --> n_claude_rules_platform_environment_md["rules/platform/environment.md"]
  n_claude_rules_platform_md --> n_claude_rules_platform_home_writes_md["rules/platform/home-writes.md"]
  n_claude_rules_platform_md --> n_claude_rules_platform_server_md["rules/platform/server.md"]
  n_claude_rules_platform_md --> n_claude_rules_platform_tenancy_md["rules/platform/tenancy.md"]
  n_claude_rules_platform_md --> n_claude_rules_platform_testing_md["rules/platform/testing.md"]
  n_claude_rules_warehouse_md --> n_claude_rules_warehouse_movements_md["rules/warehouse/movements.md"]
  n_claude_rules_warehouse_md --> n_claude_rules_warehouse_orders_md["rules/warehouse/orders.md"]
  n_claude_rules_warehouse_md --> n_claude_rules_warehouse_products_md["rules/warehouse/products.md"]
  n_claude_rules_warehouse_md --> n_claude_rules_warehouse_suppliers_md["rules/warehouse/suppliers.md"]
```

## Every page, with its links

| Page | Size | Links to | Linked from |
|---|---:|---:|---:|
| `.claude/rules/nodes.md` | 26.1 KB | 16 | 17 |
| `docs/history/nodes.md` | 448.7 KB | 3 | 16 |
| `docs/history/nodes.md` | 448.7 KB | 3 | 16 |
| `docs/history/nodes.md` | 448.7 KB | 3 | 16 |
| `.claude/rules/invoicing.md` | 23.4 KB | 8 | 10 |
| `docs/history/fiscal.md` | 197.6 KB | 2 | 10 |
| `docs/history/invoicing.md` | 158.7 KB | 1 | 10 |
| `.claude/rules/fiscal.md` | 13.0 KB | 7 | 9 |
| `.claude/rules/platform.md` | 17.0 KB | 7 | 9 |
| `docs/architecture/the-turn-protocol.md` | 107.0 KB | 1 | 8 |
| `.claude/rules/access.md` | 27.4 KB | 3 | 7 |
| `.claude/rules/warehouse.md` | 3.7 KB | 5 | 7 |
| `docs/architecture.md` | 6.7 KB | 3 | 7 |
| `docs/api.md` | 21.3 KB | 2 | 6 |
| `docs/history/warehouse.md` | 101.3 KB | 3 | 6 |
| `.claude/rules/files.md` | 34.7 KB | 2 | 5 |
| `.claude/rules/fiscal/cash-register.md` | 31.1 KB | 3 | 5 |
| `.claude/rules/nodes/the-turn.md` | 39.6 KB | 3 | 5 |
| `docs/architecture/desktop.md` | 23.1 KB | 4 | 5 |
| `docs/fr/FR-14-lgr-desktop-app-server-mode.md` | 155.7 KB | 3 | 5 |
| `.claude/rules/accounting.md` | 39.7 KB | 3 | 4 |
| `.claude/rules/fiscal/session-auto-close.md` | 29.3 KB | 4 | 4 |
| `.claude/rules/nodes/standby.md` | 21.7 KB | 2 | 4 |
| `.claude/rules/reporting.md` | 38.0 KB | 1 | 4 |
| `docs/architecture/nodes.md` | 156.3 KB | 3 | 4 |
| `docs/data-model.md` | 20.0 KB | 2 | 4 |
| `docs/fr/FR-25a-books-schema-reconciliation.md` | 40.0 KB | 1 | 4 |
| `docs/fr/FR-29-atomic-bookings-records-runtime.md` | 54.4 KB | 4 | 4 |
| `docs/fr/FR-30-speed-at-shop-volume.md` | 65.1 KB | 5 | 4 |
| `docs/fr/FR-31-forms-and-lists-that-do-not-lose-or-mislead.md` | 63.9 KB | 5 | 4 |
| `docs/fr/FR-32-code-health.md` | 61.3 KB | 4 | 4 |
| `docs/fr/README.md` | 20.4 KB | 28 | 4 |
| `docs/history/access.md` | 83.7 KB | 1 | 4 |
| `.claude/rules/deployment.md` | 6.7 KB | 1 | 3 |
| `.claude/rules/fiscal/payment-receipts.md` | 34.6 KB | 4 | 3 |
| `.claude/rules/fiscal/second-receipt.md` | 10.1 KB | 3 | 3 |
| `.claude/rules/fiscal/till-pages.md` | 16.6 KB | 2 | 3 |
| `.claude/rules/nodes/supervisor.md` | 39.7 KB | 2 | 3 |
| `.claude/rules/platform/agent-files.md` | 3.5 KB | 1 | 3 |
| `.claude/rules/platform/environment.md` | 3.4 KB | 1 | 3 |
| `.claude/rules/platform/home-writes.md` | 10.3 KB | 2 | 3 |
| `.claude/rules/platform/server.md` | 11.8 KB | 2 | 3 |
| `.claude/rules/platform/tenancy.md` | 13.3 KB | 1 | 3 |
| `.claude/rules/platform/testing.md` | 6.4 KB | 1 | 3 |
| `.claude/rules/web-app.md` | 39.4 KB | 3 | 3 |
| `docs/architecture/updates-without-a-gap.md` | 333.8 KB | 3 | 3 |
| `docs/fr/FR-09-pos-end-of-day-close.md` | 21.5 KB | 3 | 3 |
| `docs/fr/FR-25-books-payroll-and-bg-filings.md` | 183.6 KB | 1 | 3 |
| `docs/history/accounting.md` | 76.8 KB | 1 | 3 |
| `docs/history/files.md` | 75.9 KB | 2 | 3 |
| `docs/models/core/identity.md` | 12.8 KB | 1 | 3 |
| `docs/models/warehouse/stock-movement.md` | 19.0 KB | 1 | 3 |
| `.claude/rules/access/address-proof.md` | 18.4 KB | 2 | 2 |
| `.claude/rules/access/linked-member-invitations.md` | 18.5 KB | 2 | 2 |
| `.claude/rules/accounting/books-home.md` | 6.5 KB | 2 | 2 |
| `.claude/rules/files/backups.md` | 19.1 KB | 2 | 2 |
| `.claude/rules/fiscal/devices.md` | 39.4 KB | 3 | 2 |
| `.claude/rules/invoicing/cash-sales.md` | 10.8 KB | 2 | 2 |
| `.claude/rules/invoicing/contact-ledger.md` | 10.8 KB | 2 | 2 |
| `.claude/rules/invoicing/document-form.md` | 30.3 KB | 2 | 2 |
| `.claude/rules/invoicing/email.md` | 9.3 KB | 2 | 2 |
| `.claude/rules/invoicing/numbering.md` | 13.1 KB | 2 | 2 |
| `.claude/rules/invoicing/prints.md` | 15.6 KB | 2 | 2 |
| `.claude/rules/invoicing/stock-links.md` | 21.0 KB | 2 | 2 |
| `.claude/rules/nodes/closing-shell.md` | 6.0 KB | 2 | 2 |
| `.claude/rules/nodes/homes-moves.md` | 23.4 KB | 2 | 2 |
| `.claude/rules/nodes/lan-ca.md` | 2.6 KB | 3 | 2 |
| `.claude/rules/nodes/macos.md` | 3.2 KB | 3 | 2 |
| `.claude/rules/nodes/master-services.md` | 36.6 KB | 2 | 2 |
| `.claude/rules/nodes/mirror.md` | 17.3 KB | 2 | 2 |
| `.claude/rules/nodes/packages.md` | 12.4 KB | 3 | 2 |
| `.claude/rules/nodes/recovery.md` | 35.8 KB | 2 | 2 |
| `.claude/rules/nodes/start-install.md` | 5.4 KB | 3 | 2 |
| `.claude/rules/nodes/way-back-asked.md` | 4.6 KB | 4 | 2 |
| `.claude/rules/nodes/way-back-shell.md` | 6.1 KB | 3 | 2 |
| `.claude/rules/warehouse/movements.md` | 27.3 KB | 2 | 2 |
| `.claude/rules/warehouse/orders.md` | 15.8 KB | 2 | 2 |
| `.claude/rules/warehouse/products.md` | 22.8 KB | 2 | 2 |
| `.claude/rules/warehouse/suppliers.md` | 14.1 KB | 2 | 2 |
| `docs/agents/code-graph.md` | 15.5 KB | 53 | 2 |
| `docs/agents/code-graph.md` | 15.5 KB | 53 | 2 |
| `docs/agents/code-graph.md` | 15.5 KB | 53 | 2 |
| `docs/deployment.md` | 8.3 KB | 2 | 2 |
| `docs/fr/FR-13-backup-archive.md` | 86.6 KB | 0 | 2 |
| `docs/fr/FR-14-field-runs/desktop-v0.1.18-turn-run-sheet.md` | 6.6 KB | 2 | 2 |
| `docs/fr/FR-21-cash-register-pos-and-cash-sales.md` | 64.6 KB | 0 | 2 |
| `docs/fr/FR-28-supplier-facts-product-search-order-tree.md` | 178.2 KB | 0 | 2 |
| `docs/fr/FR-33-stock-count-product-search.md` | 59.1 KB | 0 | 2 |
| `docs/guides/server-install.md` | 50.8 KB | 0 | 2 |
| `docs/history/deployment.md` | 6.3 KB | 1 | 2 |
| `docs/history/platform.md` | 21.2 KB | 1 | 2 |
| `docs/history/reporting.md` | 54.4 KB | 1 | 2 |
| `docs/history/web-app.md` | 44.6 KB | 1 | 2 |
| `docs/models/core/user.md` | 3.3 KB | 2 | 2 |
| `docs/models/warehouse/warehouse.md` | 4.7 KB | 1 | 2 |
| `docs/testing.md` | 7.0 KB | 2 | 2 |
| `docs/ui.md` | 15.5 KB | 2 | 2 |
| `.claude/skills/pull-plusminus-api/SKILL.md` | 15.7 KB | 1 | 1 |
| `docs/agents/architecture.md` | 6.6 KB | 2 | 1 |
| `docs/agents/commands.md` | 1.9 KB | 0 | 1 |
| `docs/agents/docs-graph.md` | 21.1 KB | 0 | 1 |
| `docs/agents/docs-graph.md` | 21.1 KB | 0 | 1 |
| `docs/agents/docs-graph.md` | 21.1 KB | 0 | 1 |
| `docs/agents/issue-workflow.md` | 0.8 KB | 0 | 1 |
| `docs/architecture/dal.md` | 3.1 KB | 0 | 1 |
| `docs/export.md` | 5.8 KB | 2 | 1 |
| `docs/fr/FR-01-unified-document-types-sales-purchase.md` | 22.3 KB | 0 | 1 |
| `docs/fr/FR-02-export-dialog-defaults.md` | 6.2 KB | 0 | 1 |
| `docs/fr/FR-03-cash-sales-outgoing-pos-layout-aggregated-export.md` | 15.1 KB | 0 | 1 |
| `docs/fr/FR-04-product-tabs-movements-inventory-counts.md` | 15.0 KB | 0 | 1 |
| `docs/fr/FR-05-grid-url-state-hover-menus-drag-drop-columns.md` | 12.8 KB | 0 | 1 |
| `docs/fr/FR-06-reports-module.md` | 18.7 KB | 0 | 1 |
| `docs/fr/FR-11-daily-digest-email.md` | 31.2 KB | 0 | 1 |
| `docs/fr/FR-12-files-app-document-ingest.md` | 10.8 KB | 0 | 1 |
| `docs/fr/FR-14-field-runs/desktop-v0.1.18-turn-run-sheet-3.md` | 6.1 KB | 2 | 1 |
| `docs/fr/FR-19-global-accounts-org-switcher.md` | 6.0 KB | 1 | 1 |
| `docs/fr/FR-21-HANDOVER.md` | 42.7 KB | 1 | 1 |
| `docs/fr/FR-22-daily-paths-ux.md` | 61.0 KB | 0 | 1 |
| `docs/fr/FR-23-cash-invoice-receipts.md` | 100.5 KB | 0 | 1 |
| `docs/fr/FR-24-one-app.md` | 37.3 KB | 0 | 1 |
| `docs/fr/FR-26-seller-and-sales-consultant-roles.md` | 26.7 KB | 0 | 1 |
| `docs/fr/FR-27-one-access-model.md` | 54.4 KB | 0 | 1 |
| `docs/fr/FR-34-profitability-report-and-report-access.md` | 19.7 KB | 0 | 1 |
| `docs/fr/FR-35-deliveries.md` | 14.3 KB | 0 | 1 |
| `docs/guides/books-split-rollout.md` | 32.3 KB | 0 | 1 |
| `docs/guides/desktop-signing.md` | 7.2 KB | 0 | 1 |
| `docs/guides/shop-rollout-staff-bg.md` | 3.3 KB | 0 | 1 |
| `docs/models/accounting/account.md` | 3.3 KB | 0 | 1 |
| `docs/models/accounting/accounting-analytic.md` | 3.3 KB | 1 | 1 |
| `docs/models/accounting/bank-account.md` | 2.2 KB | 0 | 1 |
| `docs/models/accounting/bank-reconciliation.md` | 3.1 KB | 0 | 1 |
| `docs/models/accounting/exchange-rate.md` | 2.1 KB | 0 | 1 |
| `docs/models/accounting/fiscal-period.md` | 1.8 KB | 0 | 1 |
| `docs/models/accounting/fiscal-year.md` | 1.7 KB | 0 | 1 |
| `docs/models/accounting/fixed-asset.md` | 5.3 KB | 0 | 1 |
| `docs/models/accounting/journal-entry.md` | 9.7 KB | 1 | 1 |
| `docs/models/accounting/tax-return.md` | 6.1 KB | 0 | 1 |
| `docs/models/accounting/vat-register-entry.md` | 3.0 KB | 1 | 1 |
| `docs/models/core/audit-log.md` | 1.9 KB | 0 | 1 |
| `docs/models/core/background-task.md` | 2.1 KB | 0 | 1 |
| `docs/models/core/code.md` | 1.5 KB | 0 | 1 |
| `docs/models/core/email-log.md` | 1.5 KB | 0 | 1 |
| `docs/models/core/file.md` | 2.8 KB | 0 | 1 |
| `docs/models/core/invite.md` | 2.4 KB | 0 | 1 |
| `docs/models/core/notification.md` | 2.3 KB | 0 | 1 |
| `docs/models/core/org-app.md` | 1.9 KB | 0 | 1 |
| `docs/models/core/org.md` | 5.8 KB | 0 | 1 |
| `docs/models/core/tag.md` | 2.0 KB | 0 | 1 |
| `docs/models/crm/activity.md` | 2.6 KB | 0 | 1 |
| `docs/models/crm/deal.md` | 2.9 KB | 0 | 1 |
| `docs/models/crm/lead.md` | 2.9 KB | 0 | 1 |
| `docs/models/crm/pipeline.md` | 1.9 KB | 0 | 1 |
| `docs/models/erp/bill-of-materials.md` | 2.8 KB | 0 | 1 |
| `docs/models/erp/construction-project.md` | 4.5 KB | 0 | 1 |
| `docs/models/erp/pos-session.md` | 3.5 KB | 0 | 1 |
| `docs/models/erp/pos-transaction.md` | 3.9 KB | 0 | 1 |
| `docs/models/erp/production-order.md` | 4.5 KB | 0 | 1 |
| `docs/models/hr/business-trip.md` | 3.0 KB | 0 | 1 |
| `docs/models/hr/department.md` | 1.9 KB | 0 | 1 |
| `docs/models/hr/employee-document.md` | 2.2 KB | 0 | 1 |
| `docs/models/hr/leave-balance.md` | 2.8 KB | 0 | 1 |
| `docs/models/hr/leave-request.md` | 3.1 KB | 0 | 1 |
| `docs/models/hr/leave-type.md` | 1.9 KB | 0 | 1 |
| `docs/models/invoicing/cash-order.md` | 3.3 KB | 0 | 1 |
| `docs/models/invoicing/contact.md` | 9.8 KB | 0 | 1 |
| `docs/models/invoicing/invoice.md` | 12.4 KB | 0 | 1 |
| `docs/models/invoicing/payment-order.md` | 3.8 KB | 0 | 1 |
| `docs/models/payroll/employee.md` | 6.5 KB | 0 | 1 |
| `docs/models/payroll/payroll-run.md` | 6.4 KB | 0 | 1 |
| `docs/models/payroll/payslip.md` | 4.4 KB | 0 | 1 |
| `docs/models/payroll/timesheet.md` | 1.9 KB | 0 | 1 |
| `docs/models/warehouse/inventory-count.md` | 3.4 KB | 0 | 1 |
| `docs/models/warehouse/price-list.md` | 2.0 KB | 0 | 1 |
| `docs/models/warehouse/product-supplier.md` | 5.4 KB | 0 | 1 |
| `docs/models/warehouse/product.md` | 6.0 KB | 0 | 1 |
| `docs/models/warehouse/stock-level.md` | 1.9 KB | 0 | 1 |
| `docs/use-cases.md` | 9.1 KB | 2 | 1 |
| `.claude/skills/adjust-stock/SKILL.md` | 4.5 KB | 0 | 0 |
| `.claude/skills/assign-din-tags/SKILL.md` | 6.5 KB | 0 | 0 |
| `.claude/skills/audit-regal-pz-period/SKILL.md` | 17.2 KB | 0 | 0 |
| `.claude/skills/audit-regal-sf-period/SKILL.md` | 9.4 KB | 0 | 0 |
| `.claude/skills/check-doc-sequences/SKILL.md` | 10.6 KB | 0 | 0 |
| `.claude/skills/compare-products/SKILL.md` | 6.7 KB | 0 | 0 |
| `.claude/skills/daily-import-book/SKILL.md` | 7.5 KB | 0 | 0 |
| `.claude/skills/daily-import-books/SKILL.md` | 3.1 KB | 0 | 0 |
| `.claude/skills/daily-import-close/SKILL.md` | 3.4 KB | 0 | 0 |
| `.claude/skills/daily-import-predict/SKILL.md` | 3.5 KB | 0 | 0 |
| `.claude/skills/daily-import-preflight/SKILL.md` | 5.0 KB | 0 | 0 |
| `.claude/skills/daily-import-pull/SKILL.md` | 4.1 KB | 0 | 0 |
| `.claude/skills/daily-import-verify/SKILL.md` | 3.9 KB | 0 | 0 |
| `.claude/skills/daily-import/SKILL.md` | 5.4 KB | 1 | 0 |
| `.claude/skills/deploy-prod/SKILL.md` | 17.1 KB | 0 | 0 |
| `.claude/skills/import-cash-register-sales/SKILL.md` | 9.4 KB | 0 | 0 |
| `.claude/skills/import-purchase-invoices/SKILL.md` | 5.0 KB | 0 | 0 |
| `.claude/skills/import-sales-invoices/SKILL.md` | 7.7 KB | 0 | 0 |
| `.claude/skills/lgr-vmtest/SKILL.md` | 5.6 KB | 0 | 0 |
| `.claude/skills/pull-plusminus-books/SKILL.md` | 23.6 KB | 0 | 0 |
| `.claude/skills/pull-plusminus-docs/SKILL.md` | 8.3 KB | 3 | 0 |
| `.claude/skills/receive-new-products/SKILL.md` | 8.1 KB | 0 | 0 |
| `.claude/skills/receive-stock/SKILL.md` | 7.6 KB | 0 | 0 |
| `.claude/skills/run-desktop/SKILL.md` | 9.8 KB | 0 | 0 |
| `.claude/skills/seed-clients/SKILL.md` | 4.0 KB | 0 | 0 |
| `.claude/skills/seed-products/SKILL.md` | 7.8 KB | 0 | 0 |
| `.claude/skills/seed-suppliers/SKILL.md` | 3.8 KB | 0 | 0 |
| `.claude/skills/seed-user/SKILL.md` | 5.1 KB | 0 | 0 |
| `.claude/skills/sync-test-orgs/SKILL.md` | 9.6 KB | 0 | 0 |
| `.claude/skills/temp-admin/SKILL.md` | 3.4 KB | 0 | 0 |
| `.claude/skills/transfer-stock/SKILL.md` | 5.9 KB | 0 | 0 |
| `.claude/skills/whitelist-ip/SKILL.md` | 11.5 KB | 0 | 0 |
| `CLAUDE.md` | 10.2 KB | 32 | 0 |
| `README.md` | 7.8 KB | 8 | 0 |
| `docs/api/cloud-api.md` | 5.3 KB | 0 | 0 |
| `docs/architecture/overview.md` | 9.0 KB | 3 | 0 |
| `docs/development/contributing.md` | 2.1 KB | 0 | 0 |
| `docs/development/releasing.md` | 1.7 KB | 0 | 0 |
| `docs/development/testing.md` | 3.2 KB | 0 | 0 |
| `docs/fr/FR-13-IMPLEMENTATION-PLAN.md` | 42.5 KB | 0 | 0 |
| `docs/fr/FR-27-phase-3-plan.md` | 28.6 KB | 0 | 0 |
| `docs/guides/archive-management.md` | 1.9 KB | 0 | 0 |
| `docs/guides/cloud-setup.md` | 1.7 KB | 0 | 0 |
| `docs/guides/desktop-install.md` | 3.9 KB | 3 | 0 |
| `docs/guides/desktop-updater-key.md` | 5.5 KB | 1 | 0 |
| `docs/guides/eltrade-fiscal-device.md` | 24.6 KB | 0 | 0 |
| `docs/guides/google-drive-backup.md` | 23.2 KB | 0 | 0 |
| `docs/guides/manual-test-fr14-changes.md` | 18.4 KB | 0 | 0 |
| `docs/guides/personal-data-key.md` | 3.3 KB | 0 | 0 |
| `docs/guides/shop-rollout.md` | 20.1 KB | 3 | 0 |
| `docs/models/README.md` | 7.4 KB | 53 | 0 |
| `docs/security/2026-09-21-security-review.md` | 147.7 KB | 0 | 0 |
| `docs/supto/COMPLIANCE-CHECKLIST.md` | 9.5 KB | 0 | 0 |
| `docs/supto/DATABASE-SCHEMA.md` | 40.3 KB | 0 | 0 |
| `docs/supto/FUNCTIONAL-DESCRIPTION.md` | 66.4 KB | 0 | 0 |
| `docs/supto/NRA-SUBMISSION-GUIDE.md` | 5.5 KB | 0 | 0 |

## Pages that no page links to (22)

A page in this list is reached by a search or not at all.

- `docs/api/cloud-api.md`
- `docs/architecture/overview.md`
- `docs/development/contributing.md`
- `docs/development/releasing.md`
- `docs/development/testing.md`
- `docs/fr/FR-13-IMPLEMENTATION-PLAN.md`
- `docs/fr/FR-27-phase-3-plan.md`
- `docs/guides/archive-management.md`
- `docs/guides/cloud-setup.md`
- `docs/guides/desktop-install.md`
- `docs/guides/desktop-updater-key.md`
- `docs/guides/eltrade-fiscal-device.md`
- `docs/guides/google-drive-backup.md`
- `docs/guides/manual-test-fr14-changes.md`
- `docs/guides/personal-data-key.md`
- `docs/guides/shop-rollout.md`
- `docs/models/README.md`
- `docs/security/2026-09-21-security-review.md`
- `docs/supto/COMPLIANCE-CHECKLIST.md`
- `docs/supto/DATABASE-SCHEMA.md`
- `docs/supto/FUNCTIONAL-DESCRIPTION.md`
- `docs/supto/NRA-SUBMISSION-GUIDE.md`

## Links that lead to no file (2)

- `.claude/skills/pull-plusminus-docs/SKILL.md` → `../email-plusminus-invoices/SKILL.md`
- `docs/history/reporting.md` → `…`
