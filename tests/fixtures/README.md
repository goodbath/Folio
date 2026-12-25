# Testing Folder

This folder holds regression tests and a sample multi-page book fixture to verify that Folio keeps reading progress (page, sentence, word, scroll position, and active book) intact across project changes.

Run the test suite with:

```bash
npm test
```

What is verified:
- Exact page, sentence, word, and scroll restoration across simulated reloads
- Auto-reopening the last open book after a reload and clearing it when returning to Library
- Migrating older saved progress safely without losing reading positions
- Restoring progress for re-imported PDFs via title/page/size fingerprint matching
- Clamping out-of-range positions gracefully if a book changes
- Sentence/word tokenization and live highlight mapping stability
