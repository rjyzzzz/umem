# umem core schema owner registry

`src/umem/schema.sql` 是 umem core 的唯一 canonical schema。`src/memory/schema.sql` 属于独立的 impressions 数据面，不是 umem core 的副本，也不由本表登记。

“baseline”表示该表在当前仓库基线中已经存在；后续新增或变更必须改成明确的 migration id，并同时更新 schema.sql、迁移实现和本表。

| table | owner migration | data plane | status |
|---|---|---|---|
| schema_migration | baseline | umem | existing |
| migration_report | baseline | umem | existing |
| person | baseline | umem | existing |
| memory | baseline | umem | existing |
| memory_fts | baseline | umem | existing |
| audit | baseline | umem | existing |
| affinity | baseline | umem | existing |
| affinity_log | baseline | umem | existing |
| affinity_switch | baseline | umem | existing |
| worldbook_book | baseline | umem | existing |
| worldbook_entry | baseline | umem | existing |
| worldbook_fts | baseline | umem | existing |
| worldbook_injection | baseline | umem | existing |

## 规则

- `src/umem/schema.sql` 描述最终形态；历史库升级由 migration id 完成。
- 迁移只能追加，不得偷偷改写既有 migration 的语义。
- `src/memory/schema.sql` 由 impressions 库单独负责，不能被 umem schema-check 当成重复 canonical。

## 列级 owner

`owner` 取 `baseline`（仓库基线已有）或 `scripts/migration-registry.json` 中的 migration id。`db:schema-check --column-owners` 会断言“schema 列 ↔ 本表”双向无遗漏、无陈旧项。

| table | column | owner |
|---|---|---|
| affinity | origin_key | baseline |
| affinity | person_id | baseline |
| affinity | value | baseline |
| affinity | first_seen_at | baseline |
| affinity | updated_at | baseline |
| affinity_log | id | baseline |
| affinity_log | at | baseline |
| affinity_log | origin_key | baseline |
| affinity_log | person_id | baseline |
| affinity_log | before_v | baseline |
| affinity_log | after_v | baseline |
| affinity_log | proposed | baseline |
| affinity_log | applied | baseline |
| affinity_log | cap | baseline |
| affinity_log | capped_by | baseline |
| affinity_log | reason | baseline |
| affinity_log | actor | baseline |
| affinity_log | source | baseline |
| affinity_switch | scope | baseline |
| affinity_switch | enabled | baseline |
| affinity_switch | note | baseline |
| affinity_switch | updated_at | baseline |
| audit | id | baseline |
| audit | at | baseline |
| audit | actor | baseline |
| audit | action | baseline |
| audit | target | baseline |
| audit | detail | baseline |
| memory | id | baseline |
| memory | kind | baseline |
| memory | subject | baseline |
| memory | author | baseline |
| memory | text | baseline |
| memory | sensitivity | baseline |
| memory | origin_key | baseline |
| memory | origin_kind | baseline |
| memory | evidence | baseline |
| memory | evidence_ref | baseline |
| memory | extra | baseline |
| memory | created_at | baseline |
| memory | updated_at | baseline |
| memory | last_used_at | baseline |
| memory | expires_at | baseline |
| memory | status | baseline |
| memory_fts | text_tokens | baseline |
| migration_report | id | baseline |
| migration_report | migration_id | baseline |
| migration_report | run_at | baseline |
| migration_report | merged_groups | baseline |
| migration_report | merged_rows | baseline |
| migration_report | conflicts | baseline |
| migration_report | permanent_sensitive | baseline |
| migration_report | expires_policies | baseline |
| migration_report | detail | baseline |
| migration_report | signature | baseline |
| person | person_id | baseline |
| person | display | baseline |
| person | role | baseline |
| person | access_level | baseline |
| person | note | baseline |
| person | created_at | baseline |
| person | updated_at | baseline |
| schema_migration | id | baseline |
| schema_migration | applied_at | baseline |
| worldbook_book | id | baseline |
| worldbook_book | title | baseline |
| worldbook_book | description | baseline |
| worldbook_book | enabled | baseline |
| worldbook_book | priority | baseline |
| worldbook_book | max_entries | baseline |
| worldbook_book | char_budget | baseline |
| worldbook_book | created_at | baseline |
| worldbook_book | updated_at | baseline |
| worldbook_entry | id | baseline |
| worldbook_entry | book_id | baseline |
| worldbook_entry | title | baseline |
| worldbook_entry | enabled | baseline |
| worldbook_entry | content | baseline |
| worldbook_entry | primary_keywords | baseline |
| worldbook_entry | secondary_keywords | baseline |
| worldbook_entry | activation_logic | baseline |
| worldbook_entry | constant | baseline |
| worldbook_entry | recursive | baseline |
| worldbook_entry | max_recursive_depth | baseline |
| worldbook_entry | case_sensitive | baseline |
| worldbook_entry | whole_word | baseline |
| worldbook_entry | regex | baseline |
| worldbook_entry | exclusive_group | baseline |
| worldbook_entry | allow_multiple_in_group | baseline |
| worldbook_entry | priority | baseline |
| worldbook_entry | sort_order | baseline |
| worldbook_entry | char_budget | baseline |
| worldbook_entry | cooldown_turns | baseline |
| worldbook_entry | min_activation_score | baseline |
| worldbook_entry | scope_json | baseline |
| worldbook_entry | tags | baseline |
| worldbook_entry | notes | baseline |
| worldbook_entry | source | baseline |
| worldbook_entry | created_at | baseline |
| worldbook_entry | updated_at | baseline |
| worldbook_fts | entry_id | baseline |
| worldbook_fts | tokens | baseline |
| worldbook_injection | origin_key | baseline |
| worldbook_injection | entry_id | baseline |
| worldbook_injection | last_turn | baseline |
| worldbook_injection | last_injected_at | baseline |
| worldbook_injection | inject_count | baseline |
