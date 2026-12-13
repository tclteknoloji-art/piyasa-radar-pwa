# Hesap / Bulut Senkron Kurulumu (Supabase – ücretsiz)

1. https://supabase.com → ücretsiz hesap → **New project** (bölge: Frankfurt).
2. **SQL Editor**'de aşağıdakini çalıştır:

```sql
create table if not exists public.portfolios (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.portfolios enable row level security;
create policy "own select" on public.portfolios for select using (auth.uid() = user_id);
create policy "own insert" on public.portfolios for insert with check (auth.uid() = user_id);
create policy "own update" on public.portfolios for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own delete" on public.portfolios for delete using (auth.uid() = user_id);
```

3. **Project Settings → API**: `Project URL` ve `anon public` anahtarını al (anon anahtar herkese açık olacak şekilde tasarlanmıştır; veriyi RLS kuralları korur).
4. Render → piyasa-radar-pwa → **Environment**: `SUPABASE_URL` ve `SUPABASE_ANON_KEY` ekle.
5. (İsteğe bağlı) Authentication → Providers → Email → "Confirm email" kapalı ise kayıt anında giriş olur.
