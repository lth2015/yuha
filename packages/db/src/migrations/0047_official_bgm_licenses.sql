-- A licence for one official BGM track, bought from the library
-- (docs/PAYMENTS_DESIGN.md §1, product owner 2026-11-30: "付费购买也发出去").
--
-- The official catalogue's own record: `track_licenses` belongs to user songs
-- and its foreign key is to `tracks`. One licence per buyer per track; the
-- order that paid for it is unique, so a replayed delivery writes nothing.
-- `price_paid` and `currency` are what was charged, frozen at sale time.
CREATE TABLE official_bgm_licenses (
  id          CHAR(36) CHARACTER SET ascii NOT NULL,
  bgm_id      CHAR(36) CHARACTER SET ascii NOT NULL,
  buyer_id    CHAR(36) CHARACTER SET ascii NOT NULL,
  order_id    CHAR(36) CHARACTER SET ascii NOT NULL,
  price_paid  INT          NOT NULL,
  currency    VARCHAR(8)   NOT NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY official_bgm_licenses_bgm_buyer_uk (bgm_id, buyer_id),
  UNIQUE KEY official_bgm_licenses_order_uk (order_id),
  KEY official_bgm_licenses_buyer_idx (buyer_id, created_at DESC),
  CONSTRAINT official_bgm_licenses_bgm_fk FOREIGN KEY (bgm_id) REFERENCES official_bgm (id),
  CONSTRAINT official_bgm_licenses_buyer_fk FOREIGN KEY (buyer_id) REFERENCES users (id),
  CONSTRAINT official_bgm_licenses_order_fk FOREIGN KEY (order_id) REFERENCES orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
