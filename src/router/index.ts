import { createRouter, createWebHistory } from 'vue-router'
import HomeView from '../views/HomeView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      path: '/',
      name: 'home',
      component: HomeView,
    },
    {
      path: '/document',
      name: 'documents',
      component: () => import('../views/DocumentsView.vue'),
    },
    {
      path: '/document/:id',
      name: 'document',
      component: () => import('../views/DocumentView.vue'),
    },
    {
      path: '/dictionary',
      name: 'dictionary',
      component: () => import('../views/DictionaryView.vue'),
    },
    {
      path: '/lexicon',
      name: 'lexicon',
      component: () => import('../views/LexiconView.vue'),
    },
    {
      path: '/knowledge-graph',
      name: 'knowledge-graph',
      component: () => import('../views/KnowledgeGraphView.vue'),
    },
    {
      path: '/knowledge-scopes',
      name: 'knowledge-scopes',
      component: () => import('../views/KnowledgeScopesView.vue'),
    },
    {
      path: '/wiki',
      name: 'wiki',
      component: () => import('../views/WikiView.vue'),
    },
    {
      path: '/wiki/:scopeId',
      name: 'wiki-scope',
      component: () => import('../views/WikiView.vue'),
    },
    {
      path: '/wiki/:scopeId/page/:pageId',
      name: 'wiki-page',
      component: () => import('../views/WikiPageView.vue'),
    },
    {
      // Red-link stub: rendered client-side, no page exists yet.
      path: '/wiki/:scopeId/entity/:entityId',
      name: 'wiki-stub',
      component: () => import('../views/WikiStubView.vue'),
    },
    {
      path: '/library',
      name: 'library',
      component: () => import('../views/LibraryView.vue'),
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('../views/SettingsView.vue'),
    },
    {
      path: '/cookoffs',
      name: 'cookoffs',
      component: () => import('../views/CookoffsView.vue'),
    },
  ],
})

export default router