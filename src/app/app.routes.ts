import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: '',
    loadComponent: () => import('./pages/dashboard/dashboard').then(m => m.DashboardComponent),
    title: 'Dashboard - Plan Batch to Picking'
  },
  {
    path: 'so-batches',
    loadComponent: () => import('./pages/so-batches/so-batches').then(m => m.SoBatchesComponent),
    title: 'รายละเอียดเลข Batch ตาม SO - Plan Batch to Picking'
  },
  {
    path: 'out-dhl',
    loadComponent: () => import('./pages/out-dhl/out-dhl').then(m => m.OutDhlComponent),
    title: 'ข้อมูลนอกเหนือจากระบบ TMS - Plan Batch to Picking'
  },
  {
    path: 'non-tms',
    loadComponent: () => import('./pages/out-dhl/out-dhl').then(m => m.OutDhlComponent),
    title: 'ข้อมูลนอกเหนือจากระบบ TMS - Plan Batch to Picking'
  },
  {
    path: 'trends',
    loadComponent: () => import('./pages/trends/trends').then(m => m.TrendsComponent),
    title: 'กราฟแนวโน้มความถูกต้องของ Batch - Plan Batch to Picking'
  },
  {
    path: 'ai-chat',
    loadComponent: () => import('./pages/ai-chat/ai-chat').then(m => m.AiChatComponent),
    title: 'AI Assistant - สนทนากับ AI - Plan Batch to Picking'
  },
  {
    path: 'risk-brief',
    loadComponent: () => import('./pages/risk-brief/risk-brief').then(m => m.RiskBriefComponent),
    title: 'Morning Risk Brief - ความเสี่ยงวันนี้ - Plan Batch to Picking'
  },
  {
    path: '**',
    redirectTo: ''
  }
];
