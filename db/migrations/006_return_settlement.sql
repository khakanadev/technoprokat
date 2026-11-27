-- время выдачи и возврата, залог в позиции, удержания, расчёт при возврате,
-- версия токенов для завершения сеансов после смены пароля

ALTER TABLE rentals
    ADD COLUMN issued_at    timestamptz,
    ADD COLUMN returned_at  timestamptz,
    ADD COLUMN closed_at    timestamptz;

-- залог фиксируется в позиции, как и цена: изменения каталога не меняют расчёт
ALTER TABLE rental_items
    ADD COLUMN deposit numeric(10,2) NOT NULL DEFAULT 0 CHECK (deposit >= 0);

ALTER TABLE users
    ADD COLUMN token_version integer NOT NULL DEFAULT 0;

-- состояние каждой единицы при возврате и удержание из залога
CREATE TABLE rental_item_returns (
    rental_id     bigint NOT NULL,
    equipment_id  bigint NOT NULL,
    condition     text NOT NULL CHECK (condition IN ('ok', 'service', 'broken')),
    deduction     numeric(10,2) NOT NULL DEFAULT 0 CHECK (deduction >= 0),
    reason        text CHECK (reason IN ('damage', 'incomplete', 'dirty')),
    PRIMARY KEY (rental_id, equipment_id),
    FOREIGN KEY (rental_id, equipment_id) REFERENCES rental_items (rental_id, equipment_id) ON DELETE CASCADE,
    CONSTRAINT rental_item_returns_reason_check2 CHECK ((deduction > 0) = (reason IS NOT NULL))
);

-- расчёт фиксируется при возврате и больше не пересчитывается
CREATE TABLE rental_settlements (
    rental_id         bigint PRIMARY KEY REFERENCES rentals (id) ON DELETE CASCADE,
    return_date       date NOT NULL,
    daily_total       numeric(12,2) NOT NULL CHECK (daily_total >= 0),
    planned_total     numeric(12,2) NOT NULL CHECK (planned_total >= 0),
    overdue_days      integer NOT NULL CHECK (overdue_days >= 0),
    overdue_fee       numeric(12,2) NOT NULL CHECK (overdue_fee >= 0),
    deposit_total     numeric(12,2) NOT NULL CHECK (deposit_total >= 0),
    deductions_total  numeric(12,2) NOT NULL CHECK (deductions_total >= 0),
    deposit_refund    numeric(12,2) NOT NULL CHECK (deposit_refund >= 0),
    extra_charge      numeric(12,2) NOT NULL CHECK (extra_charge >= 0),
    amount_due        numeric(12,2) NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT now(),
    CHECK (deposit_refund - extra_charge = deposit_total - deductions_total),
    CHECK (amount_due = planned_total + overdue_fee + extra_charge)
);

CREATE INDEX rentals_closed_at_idx ON rentals (closed_at) WHERE closed_at IS NOT NULL;

CREATE FUNCTION forbid_settlement_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Расчёт по аренде после возврата не изменяется' USING ERRCODE = 'P0001';
END $$;

CREATE TRIGGER rental_settlements_no_change BEFORE UPDATE OR DELETE ON rental_settlements
    FOR EACH ROW EXECUTE FUNCTION forbid_settlement_change();
CREATE TRIGGER rental_item_returns_no_change BEFORE UPDATE OR DELETE ON rental_item_returns
    FOR EACH ROW EXECUTE FUNCTION forbid_settlement_change();

-- перенос данных: залог позиций, время выдачи, возврата и закрытия из истории
UPDATE rental_items ri SET deposit = e.deposit FROM equipment e WHERE e.id = ri.equipment_id;

UPDATE rentals r SET
    issued_at   = (SELECT min(created_at) FROM rental_events
                    WHERE rental_id = r.id AND type = 'status' AND text = 'Подтверждена → Выдана'),
    returned_at = (SELECT min(created_at) FROM rental_events
                    WHERE rental_id = r.id AND type = 'status' AND text = 'Выдана → Возвращена'),
    closed_at   = (SELECT min(created_at) FROM rental_events
                    WHERE rental_id = r.id AND type = 'status' AND text = 'Возвращена → Закрыта')
WHERE r.status_id IN (3, 4, 5);

-- если записи в истории нет, берём даты аренды
UPDATE rentals SET issued_at = (date_from + time '10:00') AT TIME ZONE 'Europe/Kaliningrad'
 WHERE status_id IN (3, 4, 5) AND issued_at IS NULL;
UPDATE rentals SET returned_at = (date_to + time '18:00') AT TIME ZONE 'Europe/Kaliningrad'
 WHERE status_id IN (4, 5) AND returned_at IS NULL;
UPDATE rentals SET closed_at = returned_at WHERE status_id = 5 AND closed_at IS NULL;

-- аренды, возвращённые до обновления, сохраняют прежние суммы: без доплаты и удержаний
INSERT INTO rental_settlements (rental_id, return_date, daily_total, planned_total, overdue_days, overdue_fee,
                                deposit_total, deductions_total, deposit_refund, extra_charge, amount_due, created_at)
SELECT r.id, (r.returned_at AT TIME ZONE 'Europe/Kaliningrad')::date,
       sum(ri.price_per_day), sum(ri.price_per_day) * (r.date_to - r.date_from + 1), 0, 0,
       sum(ri.deposit), 0, sum(ri.deposit), 0, sum(ri.price_per_day) * (r.date_to - r.date_from + 1), r.returned_at
FROM rentals r JOIN rental_items ri ON ri.rental_id = r.id
WHERE r.status_id IN (4, 5)
GROUP BY r.id;

ALTER TABLE rentals
    ADD CONSTRAINT rentals_issued_at_check   CHECK (status_id NOT IN (3, 4, 5) OR issued_at IS NOT NULL),
    ADD CONSTRAINT rentals_returned_at_check CHECK (status_id NOT IN (4, 5) OR returned_at IS NOT NULL),
    ADD CONSTRAINT rentals_closed_at_check   CHECK (status_id <> 5 OR closed_at IS NOT NULL);

CREATE FUNCTION local_today() RETURNS date LANGUAGE sql STABLE AS $$
    SELECT (now() AT TIME ZONE 'Europe/Kaliningrad')::date;
$$;

-- сутки просрочки: после даты окончания до дня возврата включительно
CREATE FUNCTION overdue_days(p_date_to date, p_at date) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
    SELECT greatest(p_at - p_date_to, 0);
$$;

CREATE FUNCTION money_text(p numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT replace(to_char(p, 'FM999999990.00'), '.', ',') || ' ₽';
$$;

-- техника аренды, которую нельзя подтвердить или выдать: неисправна, на обслуживании или в архиве
CREATE FUNCTION unavailable_equipment(p_rental_id bigint) RETURNS text LANGUAGE sql STABLE AS $$
    SELECT string_agg(e.inventory_no || ' ' || e.name || ' (' ||
                      CASE WHEN NOT e.is_active THEN 'в архиве'
                           WHEN e.condition = 'broken' THEN 'сломана'
                           ELSE 'на обслуживании' END || ')', ', ' ORDER BY e.inventory_no)
    FROM rental_items ri JOIN equipment e ON e.id = ri.equipment_id
    WHERE ri.rental_id = p_rental_id AND (e.condition <> 'ok' OR NOT e.is_active);
$$;

DROP VIEW v_report_monthly;
DROP VIEW v_top_equipment;
DROP VIEW v_rental_totals;
DROP FUNCTION change_rental_status(bigint, text, uuid, timestamptz);

-- смена статуса аренды: роль, допустимость перехода, исправность и занятость техники,
-- время выдачи, данные возврата с расчётом и запись в историю.
-- выполняется с правами владельца: учётка приложения не меняет состояние и расчёт напрямую.
-- ошибки уходят в API кодами TP400 / TP403 / TP404
CREATE FUNCTION change_rental_status(
    p_rental_id  bigint,
    p_to_code    text,
    p_actor_id   uuid,
    p_now        timestamptz DEFAULT now(),
    p_returns    jsonb DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_rental      rentals%ROWTYPE;
    v_role_id     smallint;
    v_role_code   text;
    v_to_id       smallint;
    v_from_title  text;
    v_to_title    text;
    v_busy        text;
    v_local       timestamp;
    v_event       text;
    v_el          jsonb;
    v_eq          bigint;
    v_inv         text;
    v_cond        text;
    v_ded_text    text;
    v_ded         numeric;
    v_reason      text;
    v_seen        bigint[] := '{}';
    v_missing     text;
    v_details     text;
    v_s           rental_settlements%ROWTYPE;
BEGIN
    SELECT u.role_id, ro.code INTO v_role_id, v_role_code
    FROM users u JOIN roles ro ON ro.id = u.role_id
    WHERE u.id = p_actor_id AND u.is_active;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Пользователь не найден или заблокирован' USING ERRCODE = 'TP403';
    END IF;

    SELECT id, title INTO v_to_id, v_to_title FROM rental_statuses WHERE code = p_to_code;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Неизвестное состояние: %', p_to_code USING ERRCODE = 'TP400';
    END IF;

    -- блокируем строку, чтобы два запроса не меняли статус одной аренды одновременно
    SELECT * INTO v_rental FROM rentals WHERE id = p_rental_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Аренда % не найдена', p_rental_id USING ERRCODE = 'TP404';
    END IF;

    IF v_role_code = 'client' AND v_rental.client_id <> p_actor_id THEN
        RAISE EXCEPTION 'Клиент может изменять только свои аренды' USING ERRCODE = 'TP403';
    END IF;

    SELECT title INTO v_from_title FROM rental_statuses WHERE id = v_rental.status_id;

    -- переход есть, но не для этой роли -> 403; такого перехода нет вообще -> 400
    IF NOT EXISTS (SELECT 1 FROM status_transitions
                   WHERE from_status_id = v_rental.status_id AND to_status_id = v_to_id
                     AND role_id = v_role_id) THEN
        IF EXISTS (SELECT 1 FROM status_transitions
                   WHERE from_status_id = v_rental.status_id AND to_status_id = v_to_id) THEN
            RAISE EXCEPTION 'Переход «%» → «%» не разрешён роли', v_from_title, v_to_title
                USING ERRCODE = 'TP403';
        END IF;
        RAISE EXCEPTION 'Переход «%» → «%» запрещён', v_from_title, v_to_title
            USING ERRCODE = 'TP400';
    END IF;

    IF p_returns IS NOT NULL AND p_to_code <> 'returned' THEN
        RAISE EXCEPTION 'Данные возврата указываются только при приёме техники' USING ERRCODE = 'TP400';
    END IF;

    v_event := v_from_title || ' → ' || v_to_title;

    IF p_to_code IN ('confirmed', 'issued') THEN
        v_busy := unavailable_equipment(p_rental_id);
        IF v_busy IS NOT NULL THEN
            RAISE EXCEPTION 'Техника недоступна: %', v_busy USING ERRCODE = 'TP400';
        END IF;
    END IF;

    IF p_to_code = 'confirmed' THEN
        -- лок по каждой единице техники, иначе две параллельные заявки на одни даты
        -- обе пройдут проверку занятости
        PERFORM pg_advisory_xact_lock(ri.equipment_id)
        FROM rental_items ri WHERE ri.rental_id = p_rental_id ORDER BY ri.equipment_id;

        SELECT string_agg(b.inventory_no || ' ' || b.name, ', ') INTO v_busy
        FROM busy_equipment(p_rental_id) b;
        IF v_busy IS NOT NULL THEN
            RAISE EXCEPTION 'Техника занята на эти даты: %', v_busy USING ERRCODE = 'TP400';
        END IF;
        UPDATE rentals SET manager_id = p_actor_id WHERE id = p_rental_id;
    END IF;

    -- выдача только в часы работы пункта
    IF p_to_code = 'issued' THEN
        v_local := p_now AT TIME ZONE 'Europe/Kaliningrad';
        IF extract(isodow FROM v_local) = 7
           OR v_local::time < time '09:00' OR v_local::time > time '19:00' THEN
            RAISE EXCEPTION 'Выдача возможна только пн–сб с 9:00 до 19:00' USING ERRCODE = 'TP400';
        END IF;
        UPDATE rentals SET issued_at = p_now WHERE id = p_rental_id;
    END IF;

    -- приём: состояние каждой единицы обязательно, удержание только с причиной;
    -- доплата за сутки после даты окончания по ценам позиций, расчёт сохраняется
    IF p_to_code = 'returned' THEN
        IF p_returns IS NULL OR jsonb_typeof(p_returns) <> 'array' THEN
            RAISE EXCEPTION 'Укажите состояние каждой единицы техники' USING ERRCODE = 'TP400';
        END IF;

        FOR v_el IN SELECT value FROM jsonb_array_elements(p_returns) LOOP
            IF jsonb_typeof(v_el) <> 'object' OR coalesce(v_el ->> 'equipment_id', '') !~ '^\d{1,18}$' THEN
                RAISE EXCEPTION 'Неверный формат данных возврата' USING ERRCODE = 'TP400';
            END IF;
            v_eq := (v_el ->> 'equipment_id')::bigint;
            SELECT e.inventory_no INTO v_inv
            FROM rental_items ri JOIN equipment e ON e.id = ri.equipment_id
            WHERE ri.rental_id = p_rental_id AND ri.equipment_id = v_eq;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Техника % не входит в эту аренду', v_eq USING ERRCODE = 'TP400';
            END IF;
            IF v_eq = ANY (v_seen) THEN
                RAISE EXCEPTION 'Техника % указана дважды', v_inv USING ERRCODE = 'TP400';
            END IF;
            v_seen := v_seen || v_eq;

            v_cond := v_el ->> 'condition';
            IF v_cond IS NULL OR v_cond NOT IN ('ok', 'service', 'broken') THEN
                RAISE EXCEPTION 'Укажите состояние техники %', v_inv USING ERRCODE = 'TP400';
            END IF;

            v_ded_text := coalesce(nullif(v_el ->> 'deduction', ''), '0');
            IF v_ded_text LIKE '-%' THEN
                RAISE EXCEPTION 'Удержание по % не может быть отрицательным', v_inv USING ERRCODE = 'TP400';
            END IF;
            IF v_ded_text !~ '^\d{1,8}(\.\d{1,2})?$' THEN
                RAISE EXCEPTION 'Удержание по %: сумма в рублях, не более двух знаков после запятой', v_inv
                    USING ERRCODE = 'TP400';
            END IF;
            v_ded := v_ded_text::numeric;

            v_reason := nullif(v_el ->> 'reason', '');
            IF v_reason IS NOT NULL AND v_reason NOT IN ('damage', 'incomplete', 'dirty') THEN
                RAISE EXCEPTION 'Недопустимая причина удержания по %', v_inv USING ERRCODE = 'TP400';
            END IF;
            IF v_ded > 0 AND v_reason IS NULL THEN
                RAISE EXCEPTION 'Укажите причину удержания по %', v_inv USING ERRCODE = 'TP400';
            END IF;
            IF v_ded = 0 AND v_reason IS NOT NULL THEN
                RAISE EXCEPTION 'Причина по % указывается только вместе с суммой удержания', v_inv
                    USING ERRCODE = 'TP400';
            END IF;

            INSERT INTO rental_item_returns (rental_id, equipment_id, condition, deduction, reason)
            VALUES (p_rental_id, v_eq, v_cond, v_ded, v_reason);
            UPDATE equipment SET condition = v_cond WHERE id = v_eq;
        END LOOP;

        SELECT string_agg(e.inventory_no, ', ' ORDER BY e.inventory_no) INTO v_missing
        FROM rental_items ri JOIN equipment e ON e.id = ri.equipment_id
        WHERE ri.rental_id = p_rental_id AND NOT (ri.equipment_id = ANY (v_seen));
        IF v_missing IS NOT NULL THEN
            RAISE EXCEPTION 'Укажите состояние техники: %', v_missing USING ERRCODE = 'TP400';
        END IF;

        v_s.rental_id   := p_rental_id;
        v_s.return_date := (p_now AT TIME ZONE 'Europe/Kaliningrad')::date;
        SELECT sum(price_per_day), sum(deposit) INTO v_s.daily_total, v_s.deposit_total
        FROM rental_items WHERE rental_id = p_rental_id;
        SELECT sum(deduction) INTO v_s.deductions_total FROM rental_item_returns WHERE rental_id = p_rental_id;
        v_s.planned_total  := v_s.daily_total * (v_rental.date_to - v_rental.date_from + 1);
        v_s.overdue_days   := overdue_days(v_rental.date_to, v_s.return_date);
        v_s.overdue_fee    := v_s.daily_total * v_s.overdue_days;
        v_s.deposit_refund := greatest(v_s.deposit_total - v_s.deductions_total, 0);
        v_s.extra_charge   := greatest(v_s.deductions_total - v_s.deposit_total, 0);
        v_s.amount_due     := v_s.planned_total + v_s.overdue_fee + v_s.extra_charge;
        v_s.created_at     := p_now;
        INSERT INTO rental_settlements VALUES (v_s.*);

        UPDATE rentals SET returned_at = p_now WHERE id = p_rental_id;

        SELECT string_agg(e.inventory_no || ' – ' ||
                          CASE x.reason WHEN 'damage' THEN 'повреждение'
                                        WHEN 'incomplete' THEN 'некомплект' ELSE 'загрязнение' END ||
                          ', ' || money_text(x.deduction), '; ' ORDER BY e.inventory_no) INTO v_details
        FROM rental_item_returns x JOIN equipment e ON e.id = x.equipment_id
        WHERE x.rental_id = p_rental_id AND x.deduction > 0;

        v_event := v_event || '. Возврат ' || to_char(p_now AT TIME ZONE 'Europe/Kaliningrad', 'DD.MM.YYYY HH24:MI') ||
            CASE WHEN v_s.overdue_days > 0
                 THEN '; просрочка ' || v_s.overdue_days || ' сут., доплата ' || money_text(v_s.overdue_fee)
                 ELSE '; без просрочки' END ||
            CASE WHEN v_s.deductions_total > 0
                 THEN '; удержания ' || money_text(v_s.deductions_total) || ' (' || v_details || ')'
                 ELSE '; удержаний нет' END ||
            '; к оплате ' || money_text(v_s.amount_due) || ', залог к возврату ' || money_text(v_s.deposit_refund);
    END IF;

    IF p_to_code = 'closed' THEN
        SELECT * INTO v_s FROM rental_settlements WHERE rental_id = p_rental_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Нет расчёта по возврату аренды %', p_rental_id USING ERRCODE = 'TP400';
        END IF;
        UPDATE rentals SET closed_at = p_now WHERE id = p_rental_id;
        v_event := v_event || '. Расчёт закрыт: к оплате ' || money_text(v_s.amount_due) ||
                   ', залог к возврату ' || money_text(v_s.deposit_refund);
    END IF;

    UPDATE rentals SET status_id = v_to_id WHERE id = p_rental_id;

    INSERT INTO rental_events (rental_id, author_id, type, text, created_at)
    VALUES (p_rental_id, p_actor_id, 'status', v_event, p_now);
END $$;

-- до возврата суммы считаются по позициям (для выданной – с доплатой на сегодня),
-- после возврата берутся из зафиксированного расчёта
CREATE VIEW v_rental_totals AS
SELECT r.id,
       r.client_id,
       r.manager_id,
       r.status_id,
       s.code  AS status_code,
       s.title AS status_title,
       r.date_from,
       r.date_to,
       r.created_at,
       r.issued_at,
       r.returned_at,
       r.closed_at,
       (r.date_to - r.date_from + 1)                                       AS days,
       coalesce(i.items_count, 0)                                          AS items_count,
       coalesce(st.daily_total, i.daily_total, 0)                          AS daily_total,
       coalesce(st.planned_total, coalesce(i.daily_total, 0) * (r.date_to - r.date_from + 1)) AS total,
       coalesce(st.overdue_days, o.days)                                   AS overdue_days,
       coalesce(st.overdue_fee, coalesce(i.daily_total, 0) * o.days)       AS overdue_fee,
       coalesce(st.deposit_total, i.deposit_total, 0)                      AS deposit_total,
       coalesce(st.deductions_total, 0)                                    AS deductions_total,
       coalesce(st.deposit_refund, i.deposit_total, 0)                     AS deposit_refund,
       coalesce(st.extra_charge, 0)                                        AS extra_charge,
       coalesce(st.amount_due, coalesce(i.daily_total, 0) * (r.date_to - r.date_from + 1 + o.days)) AS amount_due,
       (s.code = 'issued' AND r.date_to < local_today())                   AS is_overdue
FROM rentals r
JOIN rental_statuses s ON s.id = r.status_id
LEFT JOIN LATERAL (
    SELECT count(*) AS items_count, sum(price_per_day) AS daily_total, sum(deposit) AS deposit_total
    FROM rental_items WHERE rental_id = r.id
) i ON true
LEFT JOIN rental_settlements st ON st.rental_id = r.id
CROSS JOIN LATERAL (
    SELECT CASE WHEN s.code = 'issued' THEN overdue_days(r.date_to, local_today()) ELSE 0 END AS days
) o;

-- заявки считаются по месяцу создания, закрытые аренды и деньги – по месяцу закрытия
CREATE VIEW v_report_monthly AS
WITH created AS (
    SELECT date_trunc('month', created_at AT TIME ZONE 'Europe/Kaliningrad')::date AS m, count(*) AS rentals_count
    FROM rentals GROUP BY 1
), closed AS (
    SELECT date_trunc('month', closed_at AT TIME ZONE 'Europe/Kaliningrad')::date AS m,
           count(*)                    AS closed_count,
           sum(total + overdue_fee)    AS revenue,
           sum(overdue_fee)            AS overdue_fees,
           sum(deductions_total)       AS deductions
    FROM v_rental_totals WHERE status_code = 'closed' GROUP BY 1
)
SELECT extract(year FROM m)::int  AS year,
       extract(month FROM m)::int AS month,
       coalesce(c.rentals_count, 0) AS rentals_count,
       coalesce(z.closed_count, 0)  AS closed_count,
       coalesce(z.revenue, 0)       AS revenue,
       coalesce(z.overdue_fees, 0)  AS overdue_fees,
       coalesce(z.deductions, 0)    AS deductions
FROM created c FULL JOIN closed z USING (m);

-- популярность считается только по фактически выданной технике
CREATE VIEW v_top_equipment AS
SELECT e.id, e.name, e.inventory_no, c.name AS category,
       count(r.id) AS rentals_count
FROM equipment e
JOIN categories c ON c.id = e.category_id
LEFT JOIN rental_items ri ON ri.equipment_id = e.id
LEFT JOIN rentals r ON r.id = ri.rental_id AND r.status_id IN (3, 4, 5)
GROUP BY e.id, c.name;
