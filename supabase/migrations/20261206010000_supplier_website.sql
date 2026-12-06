-- Site web du fournisseur (2026-12-06).
--
-- Enregistrer une commande client ne commande pas la pièce : le caissier doit
-- encore valider le panier sur le site du fournisseur, et il l'oublie. Après
-- l'enregistrement, l'application affiche la liste des fournisseurs de la
-- commande avec un bouton « Ouvrir le fournisseur » : l'adresse de son site
-- (ou de son portail de commande) se saisit dans Fournisseurs.

alter table public.suppliers
  add column if not exists website text;

comment on column public.suppliers.website is
  'Site ou portail de commande du fournisseur, ouvert depuis la checklist « panier fournisseur » après l''enregistrement d''une commande.';
