import { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, MessageSquare, PackageCheck, PackageOpen, Pencil, Send, ShieldCheck, Lock, XCircle } from 'lucide-react-native';
import { BookingSheet } from '../../components/BookingSheet';
import { ConfirmSheet } from '../../components/ConfirmSheet';
import { LinearGradientFallback } from '../../components/Gradient';
import { Sheet } from '../../components/Sheet';
import { Banner, Button, Card, Chip, Divider, Field, IconButton, Row, StatusBadge } from '../../components/ui';
import { api, mediaUrl, type Condition, type DeductionReason, type ItemReturn, type RentalFull, type Settlement, type StatusCode } from '../../lib/api';
import { CONDITION_TITLE, REASON_TITLE, ROLE_TITLE, dateTime, days, period, rub } from '../../lib/format';
import { isStaffRole, useSession } from '../../lib/session';
import { colors, radius, space, type } from '../../lib/theme';
import { useApi } from '../../lib/useApi';

const PATH: { code: StatusCode; title: string }[] = [
  { code: 'new', title: 'Заявка' }, { code: 'confirmed', title: 'Подтв.' }, { code: 'issued', title: 'Выдана' },
  { code: 'returned', title: 'Возврат' }, { code: 'closed', title: 'Закрыта' },
];

type Action = { to: StatusCode; title: string; text: string; confirm: string; danger?: boolean; icon: typeof Lock };

export default function RentalScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const insets = useSafeAreaInsets();
  const { user } = useSession();
  const staff = isStaffRole(user);
  const { data: r, error, setData, reload } = useApi<RentalFull>(`/rentals/${id}`);
  const [action, setAction] = useState<Action | null>(null);
  const [receiving, setReceiving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editItems, setEditItems] = useState<RentalFull['items']>([]);
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);

  if (!r) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, padding: space.xl, paddingTop: insets.top + space.md, gap: space.lg }}>
        <IconButton icon={ChevronLeft} label="Назад" onPress={() => (router.canGoBack() ? router.back() : router.replace('/rentals'))} />
        {error ? <Banner text={error} /> : null}
      </View>
    );
  }

  const change = async (to: StatusCode, extra?: object) => setData(await api<RentalFull>(`/rentals/${r.id}/status`, { method: 'POST', body: { to, ...extra } }));
  const stepIndex = PATH.findIndex((p) => p.code === r.status_code);
  const cancellable = r.status_code === 'new' || r.status_code === 'confirmed';

  const cancel: Action = {
    to: 'cancelled', title: 'Отменить аренду?', confirm: 'Отменить аренду', danger: true, icon: XCircle,
    text: 'Заявка перейдёт в состояние «Отменена». Это действие нельзя отменить — для новой аренды потребуется новая заявка.',
  };
  const staffActions: Partial<Record<StatusCode, Action>> = {
    new: { to: 'confirmed', title: 'Подтвердить заявку?', confirm: 'Подтвердить', icon: ShieldCheck, text: 'Система проверит, что техника свободна на эти даты, и назначит вас ответственным.' },
    confirmed: { to: 'issued', title: 'Выдать технику?', confirm: 'Выдать', icon: PackageOpen, text: `Проверьте документ клиента, комплектность и примите залог ${rub(r.deposit_total)}.` },
    returned: {
      to: 'closed', title: 'Закрыть аренду?', confirm: `Закрыть · ${rub(r.amount_due)}`, icon: Lock,
      text: `Получите от клиента ${rub(r.amount_due)} и верните залог ${rub(r.deposit_refund)}. После закрытия расчёт не меняется.`,
    },
  };
  const primary = staff ? staffActions[r.status_code] : undefined;

  async function sendComment() {
    if (!comment.trim()) return;
    setSending(true);
    setCommentError(null);
    try {
      await api(`/rentals/${r!.id}/comments`, { method: 'POST', body: { text: comment.trim() } });
      setComment('');
      await reload();
    } catch (e) {
      setCommentError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + space.xxl }} keyboardShouldPersistTaps="handled">
        <View style={styles.hero}>
          <Image source={{ uri: mediaUrl(r.items[0]?.photo) }} style={StyleSheet.absoluteFill} contentFit="cover" />
          <LinearGradientFallback from={0.3} />
          <View style={[styles.heroBar, { top: insets.top + space.sm }]}>
            <IconButton icon={ChevronLeft} label="Назад" onPress={() => (router.canGoBack() ? router.back() : router.replace('/rentals'))} />
          </View>
          <View style={{ padding: space.lg, gap: space.sm }}>
            <StatusBadge code={r.status_code} title={r.status_title} overdue={r.is_overdue} />
            <Text style={type.title}>Аренда № {r.id}</Text>
            <Text style={type.small}>{period(r.date_from, r.date_to)} · {days(r.days)}</Text>
          </View>
        </View>

        <View style={{ paddingHorizontal: space.lg, gap: space.lg }}>
          {r.status_code !== 'cancelled' ? (
            <View style={styles.track}>
              {PATH.map((p, i) => (
                <View key={p.code} style={{ flex: 1, gap: 6 }}>
                  <View style={[styles.trackBar, { backgroundColor: i <= stepIndex ? colors.accent : colors.border }]} />
                  <Text style={[styles.trackText, i === stepIndex && { color: colors.text }]}>{p.title}</Text>
                </View>
              ))}
            </View>
          ) : null}

          {primary || cancellable || (staff && r.status_code === 'issued') || (!staff && r.status_code === 'new') ? (
            <View style={{ gap: space.sm }}>
              {staff && r.status_code === 'issued' ? <Button title="Принять технику" icon={PackageCheck} onPress={() => setReceiving(true)} /> : null}
              {primary ? <Button title={primary.confirm} icon={primary.icon} onPress={() => setAction(primary)} /> : null}
              <View style={{ flexDirection: 'row', gap: space.sm }}>
                {!staff && r.status_code === 'new' ? <Button title="Изменить" icon={Pencil} variant="secondary" style={{ flex: 1 }} onPress={() => { setEditItems(r.items); setEditing(true); }} /> : null}
                {cancellable ? <Button title="Отменить" variant="danger" style={{ flex: 1 }} onPress={() => setAction(cancel)} /> : null}
              </View>
            </View>
          ) : null}

          <Card style={{ padding: space.lg, gap: space.xs }}>
            {staff ? <><Row label="Клиент" value={r.client_name} /><Divider /></> : null}
            {staff && r.client_phone ? <><Row label="Телефон" value={r.client_phone} /><Divider /></> : null}
            <Row label="Ответственный" value={r.manager_name ?? 'ещё не назначен'} />
            {r.issued_at ? <><Divider /><Row label="Выдана" value={dateTime(r.issued_at)} /></> : null}
            {r.returned_at ? <><Divider /><Row label="Возвращена" value={dateTime(r.returned_at)} /></> : null}
          </Card>

          <View style={{ gap: space.sm }}>
            <Text style={type.caption}>Расчёт{r.status_code === 'issued' && r.overdue_days ? ' на сегодня' : ''}</Text>
            <SettlementCard s={r} days={r.days} />
            {r.status_code === 'closed' ? <Text style={type.small}>Расчёт закрыт {r.closed_at ? dateTime(r.closed_at) : ''} и не меняется при изменении цен и залогов в каталоге.</Text> : null}
          </View>

          <View style={{ gap: space.sm }}>
            <Text style={type.caption}>Техника · {r.items.length}</Text>
            {r.items.map((i) => (
              <View key={i.equipment_id} style={styles.item}>
                <Image source={{ uri: mediaUrl(i.photo) }} style={styles.thumb} contentFit="cover" />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={type.body} numberOfLines={1}>{i.name}</Text>
                  <Text style={type.small}>
                    {i.inventory_no} · {i.return_condition ? `при возврате: ${CONDITION_TITLE[i.return_condition].toLowerCase()}` : CONDITION_TITLE[i.condition]}
                  </Text>
                  {i.deduction ? <Text style={[type.small, { color: colors.danger }]}>Удержание {rub(i.deduction)} · {REASON_TITLE[i.deduction_reason!].toLowerCase()}</Text> : null}
                </View>
                <Text style={[type.body, type.number]}>{rub(i.price_per_day)}<Text style={type.small}>/сут</Text></Text>
              </View>
            ))}
          </View>

          <View style={{ gap: space.md }}>
            <Text style={type.caption}>История и комментарии</Text>
            {r.events.map((e) => (
              <View key={e.id} style={styles.event}>
                <View style={[styles.eventIcon, e.type === 'comment' && { backgroundColor: colors.surfaceRaised }]}>
                  {e.type === 'comment' ? <MessageSquare size={14} color={colors.textMuted} /> : <View style={styles.eventDot} />}
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={e.type === 'comment' ? type.body : [type.body, { fontWeight: '600' }]}>{e.text}</Text>
                  <Text style={type.small}>{e.author} · {ROLE_TITLE[e.author_role]} · {dateTime(e.created_at)}</Text>
                </View>
              </View>
            ))}
            {r.status_code !== 'closed' && r.status_code !== 'cancelled' ? (
              <View style={{ gap: space.sm }}>
                <View style={styles.compose}>
                  <TextInput
                    value={comment} onChangeText={setComment} placeholder="Комментарий к аренде" placeholderTextColor={colors.textDim}
                    style={styles.composeInput} multiline maxLength={2000} accessibilityLabel="Комментарий"
                  />
                  <IconButton icon={Send} label="Отправить комментарий" active={!!comment.trim()} onPress={sendComment} />
                </View>
                {sending ? <Text style={type.small}>Отправка…</Text> : null}
                {commentError ? <Banner text={commentError} /> : null}
              </View>
            ) : null}
          </View>
        </View>
      </ScrollView>

      {action ? (
        <ConfirmSheet
          visible title={action.title} text={action.text} confirm={action.confirm} danger={action.danger}
          onClose={() => setAction(null)} onConfirm={() => change(action.to)}
        />
      ) : null}
      {receiving ? <ReceiveSheet visible rental={r} onClose={() => setReceiving(false)} onDone={async (returns) => { await change('returned', { returns }); setReceiving(false); }} /> : null}
      {!staff ? (
        <BookingSheet
          visible={editing}
          onClose={() => setEditing(false)}
          items={editItems.map((i) => ({ id: i.equipment_id, name: i.name, daily_price: i.price_per_day, deposit: i.deposit, photo: i.photo, inventory_no: i.inventory_no }))}
          onRemove={(rid) => setEditItems((list) => list.filter((i) => i.equipment_id !== rid))}
          edit={{ rentalId: r.id, dateFrom: r.date_from, dateTo: r.date_to }}
          onDone={(updated) => { setEditing(false); setData(updated); }}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}

function SettlementCard({ s, days: n }: { s: Settlement; days: number }) {
  return (
    <Card style={{ padding: space.lg, gap: space.xs }}>
      <Row label={`По плану за ${days(n)}`} value={rub(s.total)} />
      {s.overdue_days ? <><Divider /><Row label={`Доплата за просрочку, ${days(s.overdue_days)}`} value={rub(s.overdue_fee)} /></> : null}
      {s.extra_charge ? <><Divider /><Row label="Удержания сверх залога" value={rub(s.extra_charge)} /></> : null}
      <Divider />
      <Row label="Итого к оплате" value={rub(s.amount_due)} strong />
      <Divider />
      <Row label="Залог" value={rub(s.deposit_total)} />
      {s.deductions_total ? <><Divider /><Row label="Удержания из залога" value={`− ${rub(s.deductions_total)}`} /></> : null}
      <Divider />
      <Row label="Залог к возврату" value={rub(s.deposit_refund)} strong />
    </Card>
  );
}

type Draft = { condition?: Condition; deduction: string; reason?: DeductionReason };
const MONEY_RE = /^\d{1,8}([.,]\d{1,2})?$/;

function ReceiveSheet({ visible, rental, onClose, onDone }: {
  visible: boolean; rental: RentalFull; onClose: () => void; onDone: (returns: ItemReturn[]) => Promise<void>;
}) {
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [preview, setPreview] = useState<Settlement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draft = (id: number): Draft => drafts[id] ?? { deduction: '' };
  const set = (id: number, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [id]: { ...draft(id), ...patch } }));
  const allChosen = rental.items.every((i) => draft(i.equipment_id).condition);
  const fieldError = (id: number) => {
    const d = draft(id);
    if (d.deduction && !MONEY_RE.test(d.deduction.trim())) return 'Сумма в рублях, до двух знаков после запятой';
    if (d.deduction && Number(d.deduction.replace(',', '.')) > 0 && !d.reason) return 'Укажите причину удержания';
    return null;
  };
  const deductionsValid = rental.items.every((i) => !fieldError(i.equipment_id));
  const returns = (): ItemReturn[] => rental.items.map((i) => {
    const d = draft(i.equipment_id);
    const amount = d.deduction ? Number(d.deduction.replace(',', '.')) : 0;
    return { equipment_id: i.equipment_id, condition: d.condition!, ...(amount > 0 ? { deduction: amount, reason: d.reason } : {}) };
  });

  async function loadPreview() {
    setBusy(true); setError(null);
    try {
      setPreview(await api<Settlement>(`/rentals/${rental.id}/return-preview`, { method: 'POST', body: { returns: returns() } }));
      setStep(2);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  const titles = ['Состояние техники', 'Удержания из залога', 'Расчёт при возврате'];
  return (
    <Sheet
      visible={visible} onClose={onClose} step={step} steps={3}
      title={titles[step]} subtitle={`Аренда № ${rental.id}`}
      onBack={step > 0 ? () => { setError(null); setStep(step - 1); } : undefined}
      footer={<>
        {error ? <Banner text={error} /> : null}
        {step === 0 ? <Button title="Далее" disabled={!allChosen} onPress={() => setStep(1)} /> : null}
        {step === 1 ? <Button title="Рассчитать" disabled={!deductionsValid} loading={busy} onPress={loadPreview} /> : null}
        {step === 2 ? <Button title="Принять технику" icon={PackageCheck} loading={busy} onPress={async () => {
          setBusy(true); setError(null);
          try { await onDone(returns()); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
        }} /> : null}
      </>}
    >
      {step === 0 ? (
        <>
          <Text style={type.small}>Укажите состояние каждой единицы – оно будет записано в каталог.</Text>
          {rental.items.map((i) => (
            <View key={i.equipment_id} style={{ gap: space.sm }}>
              <View style={styles.item}>
                <Image source={{ uri: mediaUrl(i.photo) }} style={styles.thumb} contentFit="cover" />
                <Text style={[type.body, { flex: 1 }]}>{i.name}</Text>
              </View>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
                {(Object.keys(CONDITION_TITLE) as Condition[]).map((c) => (
                  <Chip key={c} label={CONDITION_TITLE[c]} active={draft(i.equipment_id).condition === c} onPress={() => set(i.equipment_id, { condition: c })} />
                ))}
              </View>
            </View>
          ))}
        </>
      ) : null}
      {step === 1 ? (
        <>
          <Text style={type.small}>Если удержаний нет, оставьте поля пустыми. Удержание больше залога добавляется к оплате.</Text>
          {rental.items.map((i) => {
            const d = draft(i.equipment_id);
            return (
              <View key={i.equipment_id} style={{ gap: space.sm }}>
                <Text style={type.body}>{i.name} · залог {rub(i.deposit)} · {CONDITION_TITLE[d.condition!].toLowerCase()}</Text>
                <Field
                  label="Удержание, ₽" value={d.deduction} keyboardType="decimal-pad" placeholder="0"
                  onChangeText={(v) => set(i.equipment_id, { deduction: v })} error={fieldError(i.equipment_id)}
                />
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
                  {(Object.keys(REASON_TITLE) as DeductionReason[]).map((k) => (
                    <Chip key={k} label={REASON_TITLE[k]} active={d.reason === k} onPress={() => set(i.equipment_id, { reason: d.reason === k ? undefined : k })} />
                  ))}
                </View>
              </View>
            );
          })}
        </>
      ) : null}
      {step === 2 && preview ? (
        <View style={{ gap: space.md }}>
          <SettlementCard s={preview} days={rental.days} />
          <Text style={type.small}>Расчёт выполнен сервером на текущее время. После приёма он фиксируется и попадает в историю аренды.</Text>
        </View>
      ) : null}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  hero: { height: 300, justifyContent: 'flex-end', backgroundColor: colors.surface, marginBottom: space.lg },
  heroBar: { position: 'absolute', left: space.lg },
  track: { flexDirection: 'row', gap: 6 },
  trackBar: { height: 4, borderRadius: 2 },
  trackText: { fontSize: 11, color: colors.textDim, fontWeight: '600' },
  item: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  thumb: { width: 52, height: 52, borderRadius: radius.md, backgroundColor: colors.surfaceRaised },
  event: { flexDirection: 'row', gap: space.md },
  eventIcon: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginTop: 2 },
  eventDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.accent },
  compose: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm },
  composeInput: {
    flex: 1, minHeight: 46, maxHeight: 120, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    backgroundColor: colors.surface, color: colors.text, paddingHorizontal: space.md, paddingTop: 12, paddingBottom: 12, fontSize: 15,
  },
});
