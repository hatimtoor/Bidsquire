'use client';

// Super-admin screen to provision a metro manager (manager login + their metro
// org + county roster) without needing server access. Lists existing managers.

import { useEffect, useState, useCallback } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Loader2, Map as MapIcon, Plus, Mail, KeyRound } from 'lucide-react';
import { toast } from 'sonner';

interface Manager {
  id: string;
  name: string;
  email: string;
  metro: string | null;
  metro_slug: string | null;
  county_count: number;
  is_active: boolean;
}

// "Orleans | urban" or just "Orleans" per line → { name, tag }
function parseCounties(text: string): { name: string; tag?: string }[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, ...rest] = line.split('|');
      const tag = rest.join('|').trim();
      return { name: name.trim(), tag: tag || undefined };
    })
    .filter((c) => c.name);
}

export default function MetroManagersPage() {
  const { user, isLoading } = useAuth();
  const router = useRouter();

  const [managers, setManagers] = useState<Manager[]>([]);
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [metroName, setMetroName] = useState('');
  const [countiesText, setCountiesText] = useState('');
  const [pwMethod, setPwMethod] = useState<'link' | 'manual'>('link');
  const [password, setPassword] = useState('');

  useEffect(() => {
    if (!isLoading && !user) {
      router.push('/auth/login');
    } else if (user && user.role !== 'super_admin') {
      router.push('/admin');
    }
  }, [user, isLoading, router]);

  const load = useCallback(async () => {
    setIsLoadingData(true);
    try {
      const res = await fetch('/api/super-admin/metro-managers', { credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setManagers(Array.isArray(data.managers) ? data.managers : []);
    } catch (err) {
      console.error('Error loading metro managers:', err);
      setManagers([]);
    } finally {
      setIsLoadingData(false);
    }
  }, []);

  useEffect(() => {
    if (user && user.role === 'super_admin') load();
  }, [user, load]);

  const submit = async () => {
    if (!name.trim() || !email.trim() || !metroName.trim()) {
      toast.error('Name, email, and metro name are required.');
      return;
    }
    if (pwMethod === 'manual' && password.length < 6) {
      toast.error('Password must be at least 6 characters.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/super-admin/metro-managers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          metroName: metroName.trim(),
          counties: parseCounties(countiesText),
          pwMethod,
          password: pwMethod === 'manual' ? password : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);

      toast.success(
        pwMethod === 'link'
          ? `${data.manager.name} created — set-up link ${data.emailed ? 'emailed to' : '(email pending) for'} ${data.manager.email}`
          : `${data.manager.name} created for ${data.manager.metro}`,
        { duration: 8000 }
      );
      setName('');
      setEmail('');
      setMetroName('');
      setCountiesText('');
      setPwMethod('link');
      setPassword('');
      await load();
    } catch (err: any) {
      toast.error(err.message || 'Failed to create metro manager.');
    } finally {
      setSaving(false);
    }
  };

  if (isLoading || !user || user.role !== 'super_admin') {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="h-8 w-8 animate-spin" />
        <span className="ml-2">Loading...</span>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-gray-900 flex items-center gap-2">
          <MapIcon className="h-7 w-7" />
          Metro Managers
        </h1>
        <p className="text-gray-600">Create a manager and their metro territory, then hand them the login.</p>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Add form */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Plus className="h-5 w-5" />
              Add a metro manager
            </CardTitle>
            <CardDescription>Creates their login + a new metro organization scoped to them.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="mm-name">Full name</Label>
              <Input id="mm-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Isaac" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mm-email">Email</Label>
              <Input id="mm-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="isaac@auctionflow.com" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mm-metro">Metro name</Label>
              <Input id="mm-metro" value={metroName} onChange={(e) => setMetroName(e.target.value)} placeholder="e.g. New Orleans Metro" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mm-counties">
                Counties <span className="font-normal text-gray-400">(one per line — optional tag after a “|”)</span>
              </Label>
              <Textarea
                id="mm-counties"
                value={countiesText}
                onChange={(e) => setCountiesText(e.target.value)}
                rows={6}
                placeholder={'Orleans | urban\nJefferson | urban\nSt. Tammany | suburban\nPlaquemines | rural'}
                className="font-mono text-sm"
              />
            </div>
            <div className="space-y-2">
              <Label>How do they get their password?</Label>
              <RadioGroup value={pwMethod} onValueChange={(v) => setPwMethod(v as 'link' | 'manual')} className="gap-2">
                <label htmlFor="mm-link" className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 ${pwMethod === 'link' ? 'border-blue-300 bg-blue-50/50' : ''}`}>
                  <RadioGroupItem value="link" id="mm-link" className="mt-0.5" />
                  <div>
                    <div className="flex items-center gap-1.5 text-sm font-medium"><Mail className="h-3.5 w-3.5" /> Email them a set-up link</div>
                    <div className="text-xs text-gray-500">They click a link and choose their own password.</div>
                  </div>
                </label>
                <label htmlFor="mm-manual" className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 ${pwMethod === 'manual' ? 'border-blue-300 bg-blue-50/50' : ''}`}>
                  <RadioGroupItem value="manual" id="mm-manual" className="mt-0.5" />
                  <div>
                    <div className="flex items-center gap-1.5 text-sm font-medium"><KeyRound className="h-3.5 w-3.5" /> Set a password now</div>
                    <div className="text-xs text-gray-500">You create it and pass it to them yourself.</div>
                  </div>
                </label>
              </RadioGroup>
              {pwMethod === 'manual' ? (
                <Input
                  type="text"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Password (min 6 characters)"
                />
              ) : null}
            </div>
            <Button onClick={submit} disabled={saving} className="w-full">
              {saving ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Creating…</> : <><Plus className="mr-2 h-4 w-4" /> Create metro manager</>}
            </Button>
          </CardContent>
        </Card>

        {/* Existing managers */}
        <Card>
          <CardHeader>
            <CardTitle>Existing metro managers</CardTitle>
            <CardDescription>{managers.length} manager{managers.length !== 1 ? 's' : ''}</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {isLoadingData ? (
              <div className="flex items-center justify-center py-12 text-gray-400">
                <Loader2 className="h-5 w-5 animate-spin" />
              </div>
            ) : managers.length === 0 ? (
              <div className="px-6 py-12 text-center text-gray-500">No metro managers yet.</div>
            ) : (
              managers.map((m, i) => (
                <div key={m.id} className={`flex items-center gap-3 px-5 py-3 ${i > 0 ? 'border-t' : ''}`}>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-gray-900">{m.name}</div>
                    <div className="truncate text-xs text-gray-400">{m.email}</div>
                  </div>
                  <div className="text-right">
                    <Badge variant="outline" className="border-blue-200 bg-blue-50 text-blue-800">
                      {m.metro || 'No metro'}
                    </Badge>
                    <div className="mt-1 text-xs text-gray-400">{m.county_count} counties</div>
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
