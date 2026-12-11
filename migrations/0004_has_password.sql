-- SPDX-License-Identifier: AGPL-3.0-only
-- Copyright (C) 2026 the Emergency Fund Aquarium authors. See LICENSE.
-- 0004_has_password.sql: users.has_password. 1 when the account set its own
-- password, which every account on a self-hosted copy does (sign up, reset,
-- change password all write 1). Deleting an account always needs the password.
ALTER TABLE users ADD COLUMN has_password INTEGER NOT NULL DEFAULT 1;
