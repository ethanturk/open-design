/// Material 3 theme matching the OpenDesign palette:
/// ivory surface / near-black ink / terracotta accent / olive secondary.
/// Colors are approximations of the web design tokens (not exact hex).
import 'package:flutter/material.dart';

class OpenDesignPalette {
  static const ivory = Color(0xFFF7F2E8);
  static const ivoryRaised = Color(0xFFFFFBF3);
  static const ink = Color(0xFF1C1A17);
  static const inkMuted = Color(0xFF6E685E);
  static const terracotta = Color(0xFFC8643C);
  static const terracottaDark = Color(0xFF9E4526);
  static const olive = Color(0xFF66713F);
  static const oliveSoft = Color(0xFFE9E6D3);
  static const warmLine = Color(0xFFE3DCCB);
}

ThemeData buildOpenDesignTheme() {
  final scheme = ColorScheme.fromSeed(
    seedColor: OpenDesignPalette.terracotta,
    brightness: Brightness.light,
    surface: OpenDesignPalette.ivory,
    onSurface: OpenDesignPalette.ink,
    primary: OpenDesignPalette.terracotta,
    onPrimary: OpenDesignPalette.ivory,
    secondary: OpenDesignPalette.olive,
    onSecondary: OpenDesignPalette.ivory,
    tertiary: OpenDesignPalette.oliveSoft,
    onTertiary: OpenDesignPalette.ink,
    error: Color(0xFFB3352A),
    onError: OpenDesignPalette.ivory,
  );

  final base = ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: OpenDesignPalette.ivory,
    appBarTheme: const AppBarTheme(
      backgroundColor: OpenDesignPalette.ivory,
      foregroundColor: OpenDesignPalette.ink,
      elevation: 0,
      centerTitle: false,
    ),
    cardTheme: CardThemeData(
      color: OpenDesignPalette.ivoryRaised,
      elevation: 0,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(14))),
      surfaceTintColor: Colors.transparent,
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: OpenDesignPalette.ivoryRaised,
      indicatorColor: OpenDesignPalette.oliveSoft,
      elevation: 0,
    ),
    inputDecorationTheme: const InputDecorationTheme(
      filled: true,
      fillColor: OpenDesignPalette.ivoryRaised,
      border: OutlineInputBorder(borderRadius: BorderRadius.all(Radius.circular(12))),
    ),
    dividerColor: OpenDesignPalette.warmLine,
    textTheme: const TextTheme(
      headlineMedium: TextStyle(color: OpenDesignPalette.ink, fontWeight: FontWeight.w700),
      bodyMedium: TextStyle(color: OpenDesignPalette.ink),
      bodySmall: TextStyle(color: OpenDesignPalette.inkMuted),
    ),
  );
  return base.copyWith(appBarTheme: base.appBarTheme.copyWith(foregroundColor: OpenDesignPalette.ink));
}

ThemeData buildOpenDesignDarkTheme() {
  final scheme = ColorScheme.fromSeed(
    seedColor: OpenDesignPalette.terracotta,
    brightness: Brightness.dark,
    surface: Color(0xFF211E1A),
    onSurface: Color(0xFFF2EDE2),
    primary: Color(0xFFE08A5E),
    onPrimary: Color(0xFF2A1B12),
    secondary: Color(0xFFB4BD86),
    onSecondary: Color(0xFF22271A),
  );
  return ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: scheme.surface,
    textTheme: const TextTheme(
      bodyMedium: TextStyle(color: Color(0xFFF2EDE2)),
      bodySmall: TextStyle(color: Color(0xFFC7C0B3)),
    ),
  );
}
