# Janeiro/2027 — aulas regulares deixam de ser vendidas como experiência

Aplicado em produção em 28/12/2026, pelo painel administrativo (`/admin/sessoes`),
com os botões **Fechar** e **Editar**. Nenhum SQL foi executado, nenhuma turma foi
excluída e nenhum código novo foi necessário para isso.

O botão "Fechar" grava `sessions.status = 'CLOSED'` pela função
`admin_update_session`: a turma sai do site e da reserva, continua no painel e no
histórico, e volta com o botão "Abrir". Toda alteração fica em `admin_audit_log`.

## Diagnóstico inicial (105 turmas em janeiro, 20 reservas listadas no painel)

| Grupo | Total | Abertas | Fechadas |
|---|---|---|---|
| Nascer do Sol — Lago Norte | 18 | 17 | 1 (01/01) |
| Sunset — Lago Norte | 18 | 17 | 1 (15/01) |
| Sunset — Cápsula Bar | 18 | 17 | 1 (05/01) |
| Imersão Paranoá | 51 | 50 | 1 (05/01) |

Quatro turmas já estavam fechadas e a Sunset de 01/01 já estava às 17h por R$ 80:
edições manuais feitas entre 20/12 e 28/12, anteriores a esta mudança.

Nas turmas do Lago Norte afetadas pelo pedido havia uma reserva: 08/01 05h30,
confirmada, 1 pessoa. A Sunset de 10/01, que não mudou, tinha uma pré-reserva de 2.

## O que mudou (22 turmas, todas sem reserva)

- **Fechadas, 19:** Nascer do Sol 05h30 em 04, 06, 11, 13, 15, 18, 20, 22, 25, 27 e
  29/01; Sunset do Lago Norte 17h30 em 04, 06, 11, 13, 18, 20, 25 e 27/01.
- **De 60 min/R$ 60 para 90 min/R$ 70, 3:** Sunset do Lago Norte 17h30 em 08, 22 e 29/01.

## O que ficou diferente da grade pedida, por decisão administrativa

| Turma | Como ficou | Motivo |
|---|---|---|
| Sunset 01/01 | aberta, 17h, 90 min, R$ 80 | mantida a edição manual |
| Sunset 15/01 17h30 | fechada | mantida a edição manual |
| Nascer do Sol 08/01 05h30 | aberta, 60 min, R$ 60 | tem reserva confirmada nessas condições |

## Conferência final

- Painel: as mesmas 105 turmas, nenhuma repetida; as únicas diferenças são as 22
  acima; 20 reservas antes e depois. Cápsula Bar e Imersão Paranoá idênticos.
- Agenda pública: 82 turmas abertas — Nascer do Sol 6, Sunset do Lago Norte 9,
  Cápsula Bar 17, Imersão Paranoá 50.
- Formulário de reserva das cinco sextas abertas: duração e valor iguais aos da turma.

`supabase/diagnostics/january_2027_schedule_postcheck.sql` descreve a agenda como
foi criada em 20/12; depois desta mudança ele aponta diferenças esperadas.

## Textos do site

As páginas da Remada do Nascer do Sol e da Remada Sunset (Lago Norte) passam a
apresentar uma experiência única de 1h30, R$ 70 por pessoa, sem dia fixo da semana.
Os textos do banco (`experiences.editorial_content`) não são alterados: a revisão é
feita na leitura, em `lib/editorial/modality-copy.ts` e `lib/editorial/refine.ts`.
Datas, horários, duração e valor de cada turma continuam vindo da sessão. Turmas e
reservas antigas de 1 hora mantêm a duração e o valor com que foram registradas.
