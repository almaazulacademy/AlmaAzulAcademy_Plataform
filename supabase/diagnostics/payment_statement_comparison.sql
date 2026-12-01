-- COMPARAÇÃO COM O EXTRATO DA INFINITEPAY (SOMENTE LEITURA, SEM DADO PESSOAL)
--
-- Uma linha por reserva que pede conferência, para cruzar com "Suas vendas" →
-- "Checkout integrado" pelo order_nsu, pela transação ou por valor e data.
-- Nada aqui prova pagamento nem estorno: só o extrato prova.
--
-- prioridade 1: casos citados; 2: transação conhecida e reserva não confirmada;
-- 3: confirmada à mão (pode ter sido paga fora do link); 4: expirada com link.
with tx as (
  select r.id, count(distinct w.provider_event_id) as n,
         string_agg(distinct w.provider_event_id, ' ') as ids
  from public.reservations r join public.payment_webhook_log w on w.order_id::text = r.id::text
  where coalesce(w.provider_event_id, '') <> '' and w.source in ('WEBHOOK', 'RETURN_PAGE') group by r.id
), ev as (
  select reservation_id as id,
         bool_or(event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_CONFIRMED_RECONCILED')) as gateway,
         bool_or(event_type = 'PAYMENT_CONFIRMED_MANUAL') as manual,
         bool_or(event_type = 'PAYMENT_AFTER_EXPIRATION') as tardio
  from public.payment_events group by reservation_id
), base as (
  select r.*, coalesce(tx.n, 0) as tx_n, tx.ids, coalesce(ev.gateway, false) as gateway, coalesce(ev.manual, false) as manual, coalesce(ev.tardio, false) as tardio
  from public.reservations r left join tx on tx.id = r.id left join ev on ev.id = r.id
)
select case when public_code in ('62ABB80331', 'AAF53D853F') then 1
            when tx_n > 1 or (tx_n > 0 and status::text in ('EXPIRED', 'CANCELLED')) or (gateway and status::text = 'CANCELLED') then 2
            when manual and not gateway then 3 else 4 end as prioridade,
       public_code as reserva, id as order_nsu, status::text as situacao,
       to_char(created_at at time zone 'America/Sao_Paulo', 'YYYY-MM-DD HH24:MI') as criada,
       to_char(cancelled_at at time zone 'America/Sao_Paulo', 'YYYY-MM-DD HH24:MI') as cancelada,
       total_cents as total_centavos, gateway as confirmada_pelo_gateway, manual as confirmada_a_mao, tardio as pago_apos_prazo,
       tx_n as transacoes_vistas, coalesce(ids, '') as transacoes,
       case when gateway and status::text = 'CANCELLED' then 'Paga e cancelada: conferir estorno'
            when tx_n > 1 then 'Mais de uma transação: conferir duplicidade'
            when tx_n > 0 and status::text in ('EXPIRED', 'CANCELLED') then 'Transação conhecida: conferir se foi aprovada'
            when manual and not gateway then 'Confirmada à mão: conferir se também foi paga no link'
            else 'Expirada com link: conferir se aparece no extrato' end as conferir
from base
where public_code in ('62ABB80331', 'AAF53D853F') or tx_n > 1
   or (status::text in ('EXPIRED', 'CANCELLED') and (tx_n > 0 or gateway))
   or (manual and not gateway) or (status::text = 'EXPIRED' and checkout_url is not null)
order by prioridade, created_at desc;
