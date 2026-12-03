-- Apply once to each institution D1 before deploying recurrence-aware Worker.
ALTER TABLE classes ADD COLUMN recurrence TEXT NOT NULL DEFAULT 'weekly' CHECK (recurrence IN ('weekly','daily','biweekly'));
ALTER TABLE classes ADD COLUMN anchor_date TEXT NULL;
