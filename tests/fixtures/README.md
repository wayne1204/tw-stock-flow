# Test fixtures

`raw/` holds the few cached TWSE responses that `tests/py/*_test.py` read
from `web/data/raw/`. That cache is gitignored and lives in the R2 bucket, so
CI (`.github/workflows/ci.yml`) copies these into `web/data/raw/` before
`npm test`. They cover closed months and past days, so they never change.

If a test starts reading a new raw file, add it here too.
