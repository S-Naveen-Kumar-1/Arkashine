// src/components/KeepNearDeviceNote.jsx
//
// Compact hint shown during the soil test: the BLE link to the SOILENZ device
// drops if the phone is carried away or the screen goes to sleep.

import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Icon from 'react-native-vector-icons/MaterialCommunityIcons';
import { Radius, Spacing } from '../theme';
import useTheme from '../hooks/useTheme';

const DEFAULT_TEXT =
  'Keep your phone near the SOILENZ device and keep this screen open until the test finishes.';

export default function KeepNearDeviceNote({ text = DEFAULT_TEXT, style }) {
  const T = useTheme().colors;
  const tint = T.blue ?? '#3B82F6';

  return (
    <View
      style={[
        s.wrap,
        { backgroundColor: tint + '14', borderColor: tint + '40' },
        style,
      ]}
      accessibilityRole="text"
    >
      <Icon name="bluetooth-connect" size={18} color={tint} style={s.icon} />
      <Text style={[s.text, { color: T.textSub }]}>{text}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: Spacing.lg,
    marginVertical: Spacing.xs,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  icon: { marginRight: Spacing.sm },
  text: { flex: 1, fontSize: 12, lineHeight: 16, fontWeight: '500' },
});
