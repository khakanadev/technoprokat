-- для списка аренд без фильтров, иначе сортируется вся таблица
CREATE INDEX rentals_created_idx ON rentals (created_at DESC, id DESC);
