-- список аренд без фильтров сортируется по дате создания: индекс выдаёт страницу без сортировки всей таблицы
CREATE INDEX rentals_created_idx ON rentals (created_at DESC, id DESC);
