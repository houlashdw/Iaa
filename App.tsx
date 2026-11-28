import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { DEFAULT_SETTINGS, Settings } from './src/config';
import { unloadModel } from './src/engine';
import { normalizeCloudUrl } from './src/cloud';
import { ModelFile, listModelFiles, loadState, saveState } from './src/models';
import SetupScreen from './src/SetupScreen';
import ChatScreen from './src/ChatScreen';
import { C } from './src/theme';

function Root() {
  const insets = useSafeAreaInsets();
  const [screen, setScreen] = useState<'boot' | 'setup' | 'chat'>('boot');
  const [files, setFiles] = useState<ModelFile[]>([]);
  const [modelFile, setModelFile] = useState<string | null>(null);
  const [mmprojFile, setMmprojFile] = useState<string | null>(null);
  const [sdFile, setSdFile] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    setFiles(await listModelFiles());
  }, []);

  useEffect(() => {
    (async () => {
      const st = await loadState();
      setModelFile(st.modelFile);
      setMmprojFile(st.mmprojFile);
      setSdFile(st.sdFile);
      setSettings({ ...DEFAULT_SETTINGS, ...st.settings });
      await refresh();
      setLoaded(true);
      setScreen('setup');
    })();
  }, [refresh]);

  useEffect(() => {
    if (loaded) saveState({ modelFile, mmprojFile, sdFile, settings });
  }, [loaded, modelFile, mmprojFile, sdFile, settings]);

  const model = files.find((f) => f.name === modelFile);
  const proj = files.find((f) => f.name === mmprojFile);
  const sd = files.find((f) => f.name === sdFile);

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: C.bg,
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
      }}
    >
      <StatusBar style="light" />
      {screen === 'boot' ? (
        <View style={{ flex: 1, justifyContent: 'center' }}>
          <ActivityIndicator color={C.accent} />
        </View>
      ) : screen === 'setup' ? (
        <SetupScreen
          files={files}
          modelFile={modelFile}
          mmprojFile={mmprojFile}
          sdFile={sdFile}
          setModelFile={setModelFile}
          setMmprojFile={setMmprojFile}
          setSdFile={setSdFile}
          refresh={refresh}
          applySdProfile={(pr) =>
            setSettings((cur) => ({
              ...cur,
              sdSteps: pr.steps,
              sdSize: pr.size,
              sdCfg: pr.cfg,
              sdSampler: pr.sampler,
              sdScheduler: pr.scheduler,
            }))
          }
          settings={settings}
          onSettingsChange={setSettings}
          onStart={() => {
            setSettings((cur) => ({ ...cur, cloudEnabled: false }));
            setScreen('chat');
          }}
          onStartCloud={() => {
            setSettings((cur) => {
              const n = normalizeCloudUrl(cur.cloudUrl);
              return {
                ...cur,
                cloudEnabled: true,
                cloudUrl: 'url' in n ? n.url : cur.cloudUrl,
                cloudKey: cur.cloudKey.trim(),
              };
            });
            setScreen('chat');
          }}
        />
      ) : settings.cloudEnabled ? (
        <ChatScreen
          cloud
          modelUri=""
          mmprojUri=""
          sdUri={null}
          modelName={`Облако · ${settings.cloudUrl.replace(/^https:\/\//, '')}`}
          settings={settings}
          onSettingsChange={setSettings}
          onBack={() => setScreen('setup')}
        />
      ) : model && proj ? (
        <ChatScreen
          modelUri={model.uri}
          mmprojUri={proj.uri}
          sdUri={sd?.uri ?? null}
          modelName={model.name}
          settings={settings}
          onSettingsChange={setSettings}
          onBack={async () => {
            await unloadModel();
            setScreen('setup');
          }}
        />
      ) : null}
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Root />
    </SafeAreaProvider>
  );
}
