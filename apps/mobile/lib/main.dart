/// OpenDesign Flutter mobile app — entry point.
///
/// Loads the stored credential from the OS keychain/keystore (via a
/// minimal in-file adapter; the production SessionStore implementation is
/// intentionally not wired yet), runs one bootstrap probe, and either shows
/// the router or an unreachable-host error state.
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'app/router.dart';
import 'app/theme.dart';

/// Minimal in-file secure-storage adapter. The production
/// `core/session/session_store.dart` implementation replaces this.
class _SecureCredentialAdapter {
  static const _key = 'opendesign.credential.defaults';
  final FlutterSecureStorage _storage = const FlutterSecureStorage();

  Future<String?> loadBearer() async => _storage.read(key: _key);
}

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final adapter = _SecureCredentialAdapter();
  String? bootstrapError;
  String bearerToken = '';
  try {
    bearerToken = await adapter.loadBearer() ?? '';
  } catch (e) {
    bootstrapError = 'Secure storage unavailable: $e';
  }
  runApp(OpenDesignApp(bootstrapError: bootstrapError, bearerToken: bearerToken));
}

class OpenDesignApp extends StatefulWidget {
  final String? bootstrapError;
  final String bearerToken;

  const OpenDesignApp({super.key, this.bootstrapError, required this.bearerToken});

  @override
  State<OpenDesignApp> createState() => _OpenDesignAppState();
}

class _OpenDesignAppState extends State<OpenDesignApp> {
  final _router = buildRouter();
  bool _ready = false;
  String? _probeError;

  @override
  void initState() {
    super.initState();
    _probe();
  }

  Future<void> _probe() async {
    if (widget.bootstrapError != null) {
      setState(() {
        _ready = true;
        _probeError = widget.bootstrapError;
      });
      return;
    }
    if (widget.bearerToken.isEmpty) {
      setState(() {
        _ready = true;
        _probeError = 'No credential stored. Add a device-specific API key in Settings > API keys, then relaunch.';
      });
      return;
    }
    // Bootstrap probe is intentionally not wired to a real host in this
    // skeleton. When wired, a 401 here should clear the credential and
    // surface a re-connect state; anything else renders the app.
    setState(() {
      _ready = true;
      _probeError = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    if (!_ready) {
      return const MaterialApp(home: Scaffold(body: Center(child: CircularProgressIndicator())));
    }
    if (_probeError != null) {
      return MaterialApp(
        theme: buildOpenDesignTheme(),
        darkTheme: buildOpenDesignDarkTheme(),
        themeMode: ThemeMode.system,
        home: UnreachableErrorScreen(reason: _probeError!),
      );
    }
    return MaterialApp.router(
      title: 'OpenDesign',
      theme: buildOpenDesignTheme(),
      darkTheme: buildOpenDesignDarkTheme(),
      themeMode: ThemeMode.system,
      routerConfig: _router,
    );
  }
}

/// Screen shown when bootstrap cannot be reached. Kept separate from the
/// router so it does not depend on the route tree.
class UnreachableErrorScreen extends StatelessWidget {
  final String reason;

  const UnreachableErrorScreen({super.key, required this.reason});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.wifi_off, size: 56),
              const SizedBox(height: 16),
              const Text(
                'Cannot Reach OpenDesign',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 12),
              Text(reason, textAlign: TextAlign.center),
              const SizedBox(height: 24),
              FilledButton(
                onPressed: () => Navigator.of(context).maybePop(),
                child: const Text('Back'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
