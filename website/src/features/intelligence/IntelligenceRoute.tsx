// Movement-intelligence screens (lazy chunk).

import { useEffect } from 'react';
import type { Route } from '../../app/router';
import { useAppStore } from '../../state/appStore';
import { useIntelStore } from './store';
import { HomePage } from './HomePage';
import { TeachPage } from './TeachPage';
import { LivePage } from './LivePage';
import { PatientInsightPage } from './PatientInsightPage';
import { SessionReplayPage } from './SessionReplayPage';

export default function IntelligenceRoute({ route }: { route: Route }) {
  const status = useAppStore((s) => s.status);
  const loaded = useIntelStore((s) => s.loaded);
  useEffect(() => {
    if (status === 'ready' && !loaded) void useIntelStore.getState().load();
  }, [status, loaded]);
  switch (route.name) {
    case 'intel':
      return <HomePage patientId={route.patient} />;
    case 'intelTeach':
      return <TeachPage patientId={route.patient} />;
    case 'intelLive':
      return <LivePage patientId={route.patient} />;
    case 'intelPatient':
      return <PatientInsightPage id={route.id} />;
    case 'intelSession':
      return <SessionReplayPage id={route.id} />;
    default:
      return null;
  }
}
