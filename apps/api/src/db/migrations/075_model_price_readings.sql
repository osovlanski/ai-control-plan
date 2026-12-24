-- The last price list read from a provider's own page (API 2.51). It is a reading, not a price: nothing scores or
-- budgets with it. `model_prices` gets a row only when a person approves the difference.
CREATE TABLE model_price_readings (
  provider    TEXT PRIMARY KEY,
  source_url  TEXT NOT NULL,
  read_at     TEXT NOT NULL,
  prices_json TEXT NOT NULL
) STRICT;
