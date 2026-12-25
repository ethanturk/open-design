/// go_router route tree: Project tab, Home, Activity, Library, Settings.
///
/// The tab strip is a real Navigator 2.0 shell; every branch renders a
/// placeholder Screen for now (features/ is not generated yet). Routes are
/// preserved across pose switches: the project route keeps
/// `extra` only as an opaque identifier — state lives in Riverpod.
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

/// Placeholder screen for every branch in the skeleton.
class PlaceholderScreen extends StatelessWidget {
  final String title;
  final String subtitle;

  const PlaceholderScreen({super.key, required this.title, this.subtitle = ''});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(title)),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(title, style: Theme.of(context).textTheme.headlineMedium),
              if (subtitle.isNotEmpty) ...[
                const SizedBox(height: 8),
                Text(subtitle, textAlign: TextAlign.center, style: Theme.of(context).textTheme.bodySmall),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// Placeholder project detail screen (tab route, kept for Project deep link).
class ProjectDetailScreen extends StatelessWidget {
  const ProjectDetailScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final projectId = GoRouterState.of(context).uri.pathSegments[1];
    return PlaceholderScreen(title: 'Project', subtitle: 'id: $projectId');
  }
}

GoRouter buildRouter() {
  return GoRouter(
    initialLocation: '/home',
    routes: [
      StatefulShellRoute.indexedStack(
        builder: (context, state, navigationShell) {
          return ScaffoldWithNavBar(navigationShell: navigationShell);
        },
        branches: [
          StatefulShellBranch(
            routes: [
              GoRoute(path: '/home', builder: (_, __) => const PlaceholderScreen(title: 'Home', subtitle: 'Composer and recent projects')),
            ],
          ),
          StatefulShellBranch(
            routes: [
              GoRoute(path: '/projects', builder: (_, __) => const PlaceholderScreen(title: 'Projects', subtitle: 'Recent projects, cursor-paged')),
            ],
          ),
          StatefulShellBranch(
            routes: [
              GoRoute(path: '/activity', builder: (_, __) => const PlaceholderScreen(title: 'Activity', subtitle: 'Running work and jobs')),
            ],
          ),
          StatefulShellBranch(
            routes: [
              GoRoute(path: '/library', builder: (_, __) => const PlaceholderScreen(title: 'Library', subtitle: 'Skills, systems, templates')),
            ],
          ),
          StatefulShellBranch(
            routes: [
              GoRoute(path: '/settings', builder: (_, __) => const PlaceholderScreen(title: 'Settings', subtitle: 'Connection, device access')),
            ],
          ),
        ],
      ),
      GoRoute(path: '/project/:id', builder: (_, __) => const ProjectDetailScreen()),
    ],
  );
}

/// App shell: IndexedStack branch + bottom navigation bar. The adaptive
/// layout (Closed/Flat/Book/Tabletop) wraps this Scaffold later; for the
/// skeleton the bar is always visible with a 44pt minimum hit target.
class ScaffoldWithNavBar extends StatelessWidget {
  final StatefulNavigationShell navigationShell;

  const ScaffoldWithNavBar({super.key, required this.navigationShell});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: navigationShell,
      bottomNavigationBar: NavigationBar(
        selectedIndex: navigationShell.currentIndex,
        onDestinationSelected: (i) {
          navigationShell.goBranch(
            i,
            initialLocation: i == navigationShell.currentIndex,
          );
        },
        destinations: const [
          NavigationDestination(icon: Icon(Icons.home_outlined), label: 'Home'),
          NavigationDestination(icon: Icon(Icons.folder_outlined), label: 'Projects'),
          NavigationDestination(icon: Icon(Icons.bolt_outlined), label: 'Activity'),
          NavigationDestination(icon: Icon(Icons.auto_awesome_outlined), label: 'Library'),
          NavigationDestination(icon: Icon(Icons.settings_outlined), label: 'Settings'),
        ],
      ),
    );
  }
}
