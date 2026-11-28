import React, { useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { checkConnection } from './cloud';
import { C, S } from './theme';

type Props = {
  url: string;
  keyValue: string;
  setUrl: (v: string) => void;
  setKey: (v: string) => void;
};

/** Поля адреса и ключа облачного сервера + кнопка проверки соединения. */
export default function CloudFields({ url, keyValue, setUrl, setKey }: Props) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  const check = async () => {
    setChecking(true);
    setResult(null);
    try {
      setResult(await checkConnection(url, keyValue));
    } finally {
      setChecking(false);
    }
  };

  return (
    <View>
      <Text style={[S.dim, { marginTop: 6 }]}>
        Адрес меняется при каждом запуске ноутбука (Kaggle/Colab): вставь новый SERVER URL из
        последней ячейки. Нужен https.
      </Text>
      <TextInput
        style={[S.input, { marginTop: 6 }]}
        placeholder="https://xxxx.trycloudflare.com"
        placeholderTextColor={C.dim}
        value={url}
        onChangeText={(v) => {
          setUrl(v);
          setResult(null);
        }}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
      />
      <TextInput
        style={[S.input, { marginTop: 6 }]}
        placeholder="API KEY"
        placeholderTextColor={C.dim}
        value={keyValue}
        onChangeText={(v) => {
          setKey(v);
          setResult(null);
        }}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
      />
      <Pressable
        disabled={checking}
        onPress={check}
        style={[S.btn2, { marginTop: 8, alignSelf: 'flex-start' }, checking ? S.disabled : null]}
      >
        <Text style={S.btn2Text}>Проверить соединение</Text>
      </Pressable>
      {checking ? (
        <View style={[S.row, { marginTop: 8 }]}>
          <ActivityIndicator color={C.accent} />
          <Text style={[S.dim, { marginLeft: 8 }]}>Проверяю…</Text>
        </View>
      ) : null}
      {result ? (
        <Text style={[S.text, { marginTop: 8, color: result.ok ? C.accent : C.danger }]}>
          {result.ok ? '✓ ' : '✗ '}
          {result.message}
        </Text>
      ) : null}
    </View>
  );
}
