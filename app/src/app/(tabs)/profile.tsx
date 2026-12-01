import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import Constants from 'expo-constants';
import { ChevronRight, FolderTree, History, KeyRound, LogOut, type LucideIcon } from 'lucide-react-native';
import { ScreenHeader } from '../../components/Screen';
import { Sheet } from '../../components/Sheet';
import { Banner, Button, Card, Divider, Field } from '../../components/ui';
import { API_URL } from '../../lib/api';
import { ROLE_TITLE } from '../../lib/format';
import { useSession } from '../../lib/session';
import { colors, space, type } from '../../lib/theme';

function Link({ icon: Icon, title, onPress }: { icon: LucideIcon; title: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.link, { opacity: pressed ? 0.7 : 1 }]} accessibilityRole="button">
      <Icon size={20} color={colors.textMuted} />
      <Text style={[type.body, { flex: 1 }]}>{title}</Text>
      <ChevronRight size={18} color={colors.textDim} />
    </Pressable>
  );
}

export default function Profile() {
  const { user, signOut } = useSession();
  const [changing, setChanging] = useState(false);
  const [done, setDone] = useState(false);
  if (!user) return null;
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader title="Профиль" subtitle={ROLE_TITLE[user.role]} />
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.lg, maxWidth: 560, width: '100%', alignSelf: 'center' }}>
        <Card style={{ padding: space.lg, gap: 4 }}>
          <Text style={type.h2}>{user.full_name}</Text>
          <Text style={type.small}>{user.email}</Text>
        </Card>
        {done ? <Banner text="Пароль изменён. На других устройствах потребуется войти заново" tone="accent" /> : null}
        <Card>
          <Link icon={KeyRound} title="Сменить пароль" onPress={() => { setDone(false); setChanging(true); }} />
        </Card>
        {user.role === 'admin' ? (
          <Card>
            <Link icon={FolderTree} title="Категории техники" onPress={() => router.push('/admin/categories')} />
            <Divider />
            <Link icon={History} title="Журнал действий" onPress={() => router.push('/admin/events')} />
          </Card>
        ) : null}
        <Button title="Выйти" icon={LogOut} variant="secondary" onPress={signOut} />
        <Text style={[type.small, { textAlign: 'center', color: colors.textDim }]}>
          ТехноПрокат {Constants.expoConfig?.version} · {API_URL}
        </Text>
      </ScrollView>
      <PasswordSheet visible={changing} onClose={() => setChanging(false)} onDone={() => { setChanging(false); setDone(true); }} />
    </View>
  );
}

function PasswordSheet({ visible, onClose, onDone }: { visible: boolean; onClose: () => void; onDone: () => void }) {
  const { changePassword } = useSession();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextError = next && next.length < 10 ? 'Не менее 10 символов' : null;
  const repeatError = repeat && repeat !== next ? 'Пароли не совпадают' : null;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      setCurrent(''); setNext(''); setRepeat('');
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      visible={visible} onClose={onClose} title="Смена пароля" subtitle="Остальные сеансы будут завершены"
      footer={<>
        {error ? <Banner text={error} /> : null}
        <Button title="Сменить пароль" loading={busy} disabled={!current || !next || !!nextError || repeat !== next} onPress={submit} />
      </>}
    >
      <Field label="Текущий пароль" value={current} onChangeText={setCurrent} secureTextEntry autoComplete="current-password" />
      <Field label="Новый пароль" value={next} onChangeText={setNext} secureTextEntry autoComplete="new-password" error={nextError} hint="Не менее 10 символов" />
      <Field label="Повторите новый пароль" value={repeat} onChangeText={setRepeat} secureTextEntry autoComplete="new-password" error={repeatError} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  link: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, minHeight: 52 },
});
