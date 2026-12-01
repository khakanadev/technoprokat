import { useCallback, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft } from 'lucide-react-native';
import { Banner, Button, IconButton } from '../../components/ui';
import { api } from '../../lib/api';
import { dateTime } from '../../lib/format';
import { colors, radius, space, type } from '../../lib/theme';

interface Event { id: number; rental_id: number; type: 'status' | 'comment'; text: string; created_at: string; author: string }
interface Page { items: Event[]; total: number; page: number; pages: number }

export default function Events() {
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<Event[]>([]);
  const [info, setInfo] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (page: number) => {
    setLoading(true);
    setError(null);
    try {
      const data = await api<Page>(`/admin/events?page=${page}&limit=50`);
      setItems((prev) => (page === 1 ? data.items : [...prev, ...data.items]));
      setInfo(data);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(useCallback(() => { void load(1); }, [load]));
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={[styles.header, { paddingTop: insets.top + space.sm }]}>
        <IconButton icon={ChevronLeft} label="Назад" onPress={() => (router.canGoBack() ? router.back() : router.replace('/profile'))} />
        <View>
          <Text style={type.h2}>Журнал действий</Text>
          {info ? <Text style={type.small}>Показано {items.length} из {info.total}</Text> : null}
        </View>
      </View>
      {error ? <View style={{ paddingHorizontal: space.lg, paddingTop: space.md }}><Banner text={error} /></View> : null}
      <FlatList
        data={items}
        ListFooterComponent={info && info.page < info.pages
          ? <Button title="Показать ещё" variant="secondary" loading={loading} onPress={() => load(info.page + 1)} />
          : undefined}
        keyExtractor={(e) => String(e.id)}
        contentContainerStyle={{ padding: space.lg, gap: space.sm }}
        renderItem={({ item: e }) => (
          <Pressable style={styles.row} onPress={() => router.push(`/rental/${e.rental_id}`)}>
            <View style={[styles.mark, { backgroundColor: e.type === 'status' ? colors.accent : colors.border }]} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={type.body}>№ {e.rental_id} · {e.text}</Text>
              <Text style={type.small}>{e.author} · {dateTime(e.created_at)}</Text>
            </View>
          </Pressable>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg },
  row: { flexDirection: 'row', gap: space.md, padding: space.md, backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border },
  mark: { width: 4, borderRadius: 2 },
});
