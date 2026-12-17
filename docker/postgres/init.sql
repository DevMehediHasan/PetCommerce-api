-- Runs once, when the data volume is first created.
-- Separate database for the e2e tests (migrated by the test setup).
CREATE DATABASE petshop_test OWNER petshop;
