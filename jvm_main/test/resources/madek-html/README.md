# Madek HTML fixtures for speaking-URL → UUID resolution

Trimmed fixtures based on medienarchiv.zhdk.ch pages.

- **Entries:** `og:url` (Madek Open Graph is MediaEntry-only) plus MediaEntryShow React props.
- **Sets:** CollectionShow React props only (no `og:url`).

| Input URL | Expected result |
|---|---|
| `https://medienarchiv.zhdk.ch/sets/8f29f690-da5f-491d-9b43-d9cefa70c759` | UUID URL kept as-is |
| `https://medienarchiv.zhdk.ch/sets/festivalarchive_viper_experimental` | → `/sets/bc731f16-047a-4425-bdea-dfe43cad829c` |
| `https://medienarchiv.zhdk.ch/entries/katalog_viper_basel_2003` | → `/entries/84a381dc-8566-4a1d-8cf5-418d7cb4ec33` |
| `https://medienarchiv.zhdk.ch/media/571740af-e5ec-4c45-91c5-c934ff696b4b.jpg` | not an entity URL (og:image on the entry page) |
