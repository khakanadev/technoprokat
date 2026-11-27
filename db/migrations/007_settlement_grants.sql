-- состояние, время выдачи и возврата, ответственного и расчёт меняет только функция смены статуса:
-- приложение может изменить в аренде лишь даты (заявка «Новая»), расчёт – только читать
REVOKE UPDATE ON rentals FROM technoprokat_app;
GRANT UPDATE (date_from, date_to) ON rentals TO technoprokat_app;

GRANT SELECT ON rental_item_returns, rental_settlements TO technoprokat_app;
GRANT SELECT ON v_rental_totals, v_report_monthly, v_top_equipment TO technoprokat_app;

REVOKE ALL ON FUNCTION change_rental_status(bigint, text, uuid, timestamptz, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_rental_status(bigint, text, uuid, timestamptz, jsonb),
                          unavailable_equipment(bigint), local_today(),
                          overdue_days(date, date), money_text(numeric) TO technoprokat_app;
