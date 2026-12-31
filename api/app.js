const E = process.env;
const crypto = require('crypto');
const hash = s => crypto.createHash('sha256').update(String(s || '')).digest('hex');

async function base(chemin, method = 'GET', body, prefer) {
  const headers = { apikey: E.SUPABASE_KEY, 'content-type': 'application/json' };
  if (E.SUPABASE_KEY && E.SUPABASE_KEY.startsWith('eyJ')) headers.authorization = 'Bearer ' + E.SUPABASE_KEY;
  if (prefer) headers.prefer = prefer;
  const r = await fetch(`${E.SUPABASE_URL}/rest/v1/${chemin}`, { method, headers, body: body && JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error('Base de données : ' + t);
  return t ? JSON.parse(t) : null;
}

async function ia(consigne, modele = 'gemini-3.5-flash-lite', essai = 1) {
  const host = 'https://generativelanguage.' + 'googleapis.com';
  const r = await fetch(`${host}/v1beta/models/${modele}:generateContent?key=${E.GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: consigne }] }], generationConfig: { responseMimeType: 'application/json' } })
  });
  if ((r.status === 429 || r.status === 503) && essai === 1) {
    await new Promise(ok => setTimeout(ok, 5000));
    return ia(consigne, modele, 2);
  }
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || 'Erreur API Gemini');
  const t = (d.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  try { return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); }
  catch (e) { throw new Error("Réponse de l'IA illisible, relance la demande"); }
}

// Un cours privé n'est visible que par la personne qui l'a déposé
const visible = (c, pseudo) => !c.fiche?.prive || c.fiche.auteur === pseudo;

// Texte des cours visibles, en partageant la place entre eux
async function memoire(pseudo, filtre, max = 45000) {
  const lignes = (await base(`cours?select=titre,fiche${filtre}&order=cree.desc&limit=1000`)).filter(c => visible(c, pseudo));
  const refs = (await base('bibliotheque_documents?select=titre,type_document,sous_bloc,texte_source,prive,auteur&order=cree.desc&limit=100'))
    .filter(d => !d.prive || d.auteur === pseudo)
    ;
  const elements = [
    ...lignes.map(c => ({ titre: c.titre, type: 'cours', texte: c.fiche.texte_source || JSON.stringify(c.fiche) })),
    ...refs.map(d => ({ titre: d.titre, type: d.type_document, texte: d.texte_source }))
  ];
  const part = Math.max(800, Math.floor(max / Math.max(1, elements.length)));
  return elements.map(c => `### ${c.type} · ${c.titre}\n${c.texte.slice(0, part)}`).join('\n\n').slice(0, max);
}

const TYPES_DOCUMENTS = ['referentiel', 'exercice', 'corrige', 'complement'];
const BLOCS_SP3S = ['1.1','1.2','1.3','1.4','1.5','2.1','2.2','3.1','3.2','3.3','4.1','4.2','4.3','CG','AN'];
const libVisible = (d, pseudo) => !d.prive || d.auteur === pseudo;

const FORMAT_CAS = `JSON :
{"titre":"","contexte":"structure et situation en 5 à 6 lignes","annexes":[{"titre":"","texte":"","graphique":{"labels":[""],"valeurs":[0]}}],"consigne":""}
("graphique" : null si l'annexe n'en a pas)`;

module.exports = async (req, res) => {
  const b = req.body || {};
  const pseudo = String(b.prenom || '').trim().toLowerCase();
  const qui = 'suivi?prenom=eq.' + encodeURIComponent(pseudo);
  try {
    if (b.action === 'inscrire') {
      if (!E.APP_CODE || b.code !== E.APP_CODE) return res.status(401).json({ erreur: 'Code de la classe incorrect' });
      if (pseudo.length < 2 || String(b.mdp || '').length < 4) return res.status(400).json({ erreur: 'Identifiant (2 car. min) et mot de passe (4 car. min) requis' });
      const existe = await base(qui);
      if (existe && existe.length) return res.status(409).json({ erreur: 'Cet identifiant est déjà utilisé' });
      await base('suivi', 'POST', { prenom: pseudo, mdp: hash(b.mdp), data: { xp: 0, q: {}, min: {} } });
      return res.json({ ok: true });
    }

    if (b.action === 'recuperer') {
      const u = (await base(qui))?.[0];
      const code = String(b.secours || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (!u?.secours || u.secours !== hash(code)) return res.status(401).json({ erreur: 'Identifiant ou code de secours incorrect' });
      if (String(b.nouveau || '').length < 4) return res.status(400).json({ erreur: '4 caractères minimum' });
      const neuf = crypto.randomBytes(8).toString('hex');
      await base(qui, 'PATCH', { mdp: hash(b.nouveau), secours: hash(neuf) });
      return res.json({ secours: neuf });
    }
    
    const admin = Boolean(E.ADMIN_CODE && b.mdp === E.ADMIN_CODE);
    const user = (await base(qui))?.[0];
    if (!pseudo || (!admin && (!user || user.mdp !== hash(b.mdp)))) return res.status(401).json({ erreur: 'Identifiant ou mot de passe incorrect' });

    if (b.action === 'changer_mdp' || b.action === 'reinit_mdp') {
      const reinit = b.action === 'reinit_mdp';
      if (reinit && !admin) return res.status(403).json({ erreur: 'Réservé à l’administrateur' });
      const cible = reinit ? String(b.cible || '').trim().toLowerCase() : pseudo;
      const filtre = 'suivi?prenom=eq.' + encodeURIComponent(cible);
      if (String(b.nouveau || '').length < 4) return res.status(400).json({ erreur: '4 caractères minimum' });
      if (!(await base(filtre)).length) return res.status(404).json({ erreur: 'Identifiant introuvable' });
      await base(filtre, 'PATCH', { mdp: hash(b.nouveau) });
      return res.json({ ok: true });
    }

    if (b.action === 'nouveau_secours') {
      const neuf = crypto.randomBytes(8).toString('hex');
      await base(qui, 'PATCH', { secours: hash(neuf) });
      return res.json({ secours: neuf });
    }
    
    let out = { ok: true };
    if (b.action === 'charger') {
      const cours = (await base('cours?select=*&order=sous_bloc,cree&limit=1000')).filter(c => visible(c, pseudo));
      for (const c of cours) {
        if (c.fiche?.texte_source) { c.fiche.a_texte = true; delete c.fiche.texte_source; }
      }
      const bibliotheque = (await base('bibliotheque_documents?select=id,titre,type_document,sous_bloc,fichier_nom,consigne,prive,auteur,cree,lot_id&order=cree.desc&limit=1000'))
        .filter(d => libVisible(d, pseudo));
      const imports = await base('import_batches?select=*&auteur=eq.' + encodeURIComponent(pseudo) + '&order=cree.desc&limit=30');
      out = { cours, bibliotheque, imports, suivi: user?.data, admin };

    } else if (b.action === 'texte') {
      const c = (await base('cours?select=fiche&id=eq.' + Number(b.id)))[0];
      if (!c || !visible(c, pseudo)) return res.status(403).json({ erreur: 'Cours non accessible' });
      out = { texte: c.fiche.texte_source || '' };

    } else if (b.action === 'creer_lot') {
      const lot = await base('import_batches', 'POST', { auteur: pseudo, total_documents: Math.max(0, Math.min(1000, Number(b.total_documents) || 0)) }, 'return=representation');
      out = { lot_id: lot?.[0]?.id };
      if (!out.lot_id) throw new Error('Impossible de créer l’historique de cet import');

    } else if (b.action === 'terminer_lot') {
      const id = Number(b.lot_id);
      const lot = (await base('import_batches?select=id&id=eq.' + id + '&auteur=eq.' + encodeURIComponent(pseudo)))[0];
      if (!lot) return res.status(403).json({ erreur: 'Lot d’importation non accessible' });
      const compte = k => Math.max(0, Math.min(1000, Number(b[k]) || 0));
      await base('import_batches?id=eq.' + id, 'PATCH', {
        total_cours: compte('total_cours'), total_referentiels: compte('total_referentiels'),
        total_exercices: compte('total_exercices'), total_corriges: compte('total_corriges'),
        total_complements: compte('total_complements'), nb_erreurs: compte('nb_erreurs'),
        statut: String(b.statut || 'termine')
      });

    } else if (b.action === 'texte_document') {
      const d = (await base('bibliotheque_documents?select=*&id=eq.' + Number(b.id)))[0];
      if (!d || !libVisible(d, pseudo)) return res.status(403).json({ erreur: 'Document non accessible' });
      out = { texte: d.texte_source || '' };
} else if (b.action === 'modifier_cours') {
      const id = Number(b.id);
      const c = (await base('cours?select=fiche&id=eq.' + id))[0];
      if (!c || !visible(c, pseudo) || (c.fiche.auteur !== pseudo && !admin)) return res.status(403).json({ erreur: 'Modification réservée au propriétaire' });
      const titre = String(b.titre || '').trim().slice(0, 180);
      const bloc = String(b.sous_bloc || '');
      if (!titre || !BLOCS_SP3S.includes(bloc) || !b.fiche || typeof b.fiche !== 'object') throw new Error('Titre, bloc ou contenu manquant');
      const fiche = { ...c.fiche, ...b.fiche, auteur: c.fiche.auteur, prive: c.fiche.prive, texte_source: c.fiche.texte_source, fichier_nom: c.fiche.fichier_nom };
      const maj = await base('cours?id=eq.' + id, 'PATCH', { titre, sous_bloc: bloc, fiche }, 'return=representation');
      if (!maj?.length) throw new Error('La base a refusé la modification (droit UPDATE sur la table cours)');

    } else if (b.action === 'modifier_ia') {
      out = { fiche: await ia(`Voici une fiche de révision en JSON. Applique uniquement la demande, recopie tout le reste à l'identique et garde la même structure. N'invente rien. Réponds avec la fiche complète en JSON.
DEMANDE : ${String(b.demande || '').slice(0, 2000)}
FICHE : ${JSON.stringify(b.fiche).slice(0, 60000)}`) };

} else if (b.action === 'modifier_cours') {
      const id = Number(b.id);
      const c = (await base('cours?select=fiche&id=eq.' + id))[0];
      if (!c || !visible(c, pseudo) || (c.fiche.auteur !== pseudo && !admin)) return res.status(403).json({ erreur: 'Modification réservée au propriétaire' });
      const titre = String(b.titre || '').trim().slice(0, 180);
      const bloc = String(b.sous_bloc || '');
      if (!titre || !BLOCS_SP3S.includes(bloc) || !b.fiche || typeof b.fiche !== 'object') throw new Error('Titre, bloc ou contenu manquant');
      const fiche = { ...c.fiche, ...b.fiche, auteur: c.fiche.auteur, prive: c.fiche.prive, texte_source: c.fiche.texte_source, fichier_nom: c.fiche.fichier_nom };
      const maj = await base('cours?id=eq.' + id, 'PATCH', { titre, sous_bloc: bloc, fiche }, 'return=representation');
      if (!maj?.length) throw new Error('La base a refusé la modification (droit UPDATE sur la table cours)');

    } else if (b.action === 'modifier_ia') {
      out = { fiche: await ia(`Voici une fiche de révision en JSON. Applique uniquement la demande, recopie tout le reste à l'identique et garde la même structure. N'invente rien. Réponds avec la fiche complète en JSON.
DEMANDE : ${String(b.demande || '').slice(0, 2000)}
FICHE : ${JSON.stringify(b.fiche).slice(0, 60000)}`) };

      } else if (b.action === 'visibilite') {
      const table = b.doc ? 'bibliotheque_documents' : 'cours';
      const id = Number(b.id), prive = Boolean(b.prive);
      const x = (await base(`${table}?select=*&id=eq.${id}`))[0];
      const info = b.doc ? x : x?.fiche;
      if (!info || (!admin && info.auteur !== pseudo)) return res.status(403).json({ erreur: 'Réservé au propriétaire' });
      if (prive && !admin) return res.status(403).json({ erreur: 'Un partage public est définitif' });
      const maj = await base(`${table}?id=eq.${id}`, 'PATCH', b.doc ? { prive } : { fiche: { ...x.fiche, prive } }, 'return=representation');
      if (!maj?.length) throw new Error('La base a refusé la modification (droit UPDATE)');
      
    } else if (b.action === 'supprimer_document') {
      const d = (await base('bibliotheque_documents?select=id,prive,auteur&id=eq.' + Number(b.id)))[0];
      if (!d || (d.auteur !== pseudo && !admin)) return res.status(403).json({ erreur: 'Suppression réservée au propriétaire' });
      await base('bibliotheque_documents?id=eq.' + Number(b.id), 'DELETE');

    } else if (b.action === 'previsualiser_import') {
      const type = String(b.type_document || 'cours');
      if (!['cours', ...TYPES_DOCUMENTS].includes(type)) throw new Error('Type de document inconnu');
      const texteSource = String(b.texte || '').trim().slice(0, 60000);
      if (texteSource.length < 100) throw new Error('Le document ne contient pas assez de texte exploitable');
      const demande = String(b.consigne || '').slice(0, 2000);
      const bloc = String(b.sous_bloc || '').slice(0, 20);
      const refs = type === 'cours' ? await memoire(pseudo, '', 12000) : '';
      if (type === 'cours') {
        const anglais = bloc === 'AN'
          ? 'Ce cours est en anglais : écris les explications en français, mets dans notions le vocabulaire anglais avec traduction et sens français.'
          : '';
        const gen = await ia(`Tu es un professeur expert en BTS SP3S. Analyse ce document et produis une fiche de révision fondée sur son contenu, sans inventer. Déduis un titre précis du contenu, pas du nom de fichier. Si le référentiel fourni éclaire le cours, utilise-le pour structurer et vérifier les notions, sans lui faire dire ce qui n'y figure pas.
JSON : {"titre":"","sous_bloc":"1.1","introduction":"","chapitres":[{"titre":"","contenu":"4 à 6 phrases","points_cles":[""]}],"retenir":[""],"pieges":[""],"exemple_sp3s":"","notions":[{"terme":"","definition":""}],"qcm":[{"question":"","choix":["","","",""],"bonne":0,"explication":""}]}
3 à 5 chapitres, au moins 8 notions, 10 QCM. bonne est un index de 0 à 3. Choisis aussi le code de compétence le plus pertinent parmi : 1.1, 1.2, 1.3, 1.4, 1.5, 2.1, 2.2, 3.1, 3.2, 3.3, 4.1, 4.2, 4.3, CG, AN. Si le document est un référentiel ou un document transverse, déduis la compétence principale à partir de son contenu.
${anglais}
Consigne individuelle : ${demande || 'Aucune consigne particulière.'}
RÉFÉRENTIELS ET DOCUMENTS DE RÉFÉRENCE DISPONIBLES :
${refs || 'Aucun référentiel importé.'}
DOCUMENT À TRANSFORMER :
${texteSource}`);
        const blocIA = BLOCS_SP3S.includes(String(gen.sous_bloc || '').trim()) ? String(gen.sous_bloc).trim() : '';
        out = { type_document: type, titre: String(gen.titre || b.titre || 'Fiche sans titre'), sous_bloc: bloc || blocIA || '1.1', fiche: gen };
      } else {
        const meta = await ia(`Tu es documentaliste pour un BTS SP3S. À partir du document fourni, propose un titre court, fidèle à son contenu, et un résumé descriptif de deux phrases maximum. Ne transforme pas le document en fiche de révision et n'ajoute aucune information absente. Réponds en JSON : {"titre":"","resume":"","sous_bloc":"1.1"}. Choisis le code de compétence le plus pertinent parmi 1.1, 1.2, 1.3, 1.4, 1.5, 2.1, 2.2, 3.1, 3.2, 3.3, 4.1, 4.2, 4.3, CG, AN. Type : ${type}. Consigne : ${demande}. Document :
${texteSource.slice(0, 30000)}`);
        const blocIA = BLOCS_SP3S.includes(String(meta.sous_bloc || '').trim()) ? String(meta.sous_bloc).trim() : '';
        out = { type_document: type, titre: String(meta.titre || b.titre || 'Document sans titre'), resume: String(meta.resume || ''), sous_bloc: bloc || blocIA || '1.1' };
      }

    } else if (b.action === 'valider_import') {
      const type = String(b.type_document || '');
      const titre = String(b.titre || '').trim().slice(0, 180);
      const texteSource = String(b.texte || '').trim().slice(0, 60000);
      const demande = String(b.consigne || '').slice(0, 2000);
      const bloc = String(b.sous_bloc || '').slice(0, 20);
      if (!titre || texteSource.length < 100) throw new Error('Titre ou contenu du document manquant');
      const lotId = Number(b.lot_id) || null;
      if (lotId) {
        const lot = (await base('import_batches?select=id&id=eq.' + lotId + '&auteur=eq.' + encodeURIComponent(pseudo)))[0];
        if (!lot) throw new Error('Lot d’importation non accessible');
      }
      if (type === 'cours') {
        if (!b.fiche || typeof b.fiche !== 'object') throw new Error('La prévisualisation de la fiche est manquante');
        const fiche = { ...b.fiche, fichier_nom: String(b.fichier_nom || titre), texte_source: texteSource, consigne: demande, prive: Boolean(b.prive), auteur: pseudo, statut_revision: 'a_decouvrir', lot_id: Number(b.lot_id) || null };
        await base('cours', 'POST', { sous_bloc: bloc, titre, fiche });
      } else if (TYPES_DOCUMENTS.includes(type)) {
        await base('bibliotheque_documents', 'POST', { titre, type_document: type, sous_bloc: bloc || null, fichier_nom: String(b.fichier_nom || titre), texte_source: texteSource, consigne: demande, prive: Boolean(b.prive), auteur: pseudo, lot_id: Number(b.lot_id) || null });
      } else throw new Error('Type de document inconnu');

    } else if (b.action === 'suivi') {
      await base('suivi', 'POST', { prenom: pseudo, mdp: user ? user.mdp : hash(b.mdp), data: b.data }, 'resolution=merge-duplicates');

} else if (b.action === 'guide') {
      out = await ia(`Tu es un tuteur de BTS SP3S. Guide l'étudiant dans cet exercice UNE étape à la fois. Au début, annonce brièvement les étapes puis pose la première question. Ensuite, dis ce qui est juste ou faux dans sa réponse, corrige avec bienveillance, puis passe à la suite. Ne donne la solution d'une étape que s'il la demande. N'invente aucune donnée absente de l'énoncé. JSON : {"reponse":""}
MATIÈRE : ${String(b.matiere).slice(0, 40)}
PRÉCISIONS : ${String(b.info || '').slice(0, 1000)}
ÉNONCÉ : ${String(b.enonce).slice(0, 15000)}
ÉCHANGES : ${JSON.stringify((b.historique || []).slice(-12)).slice(0, 12000)}
MESSAGE : ${String(b.message || "Commençons l'exercice.").slice(0, 4000)}`);

    } else if (b.action === 'mise_web') {
      const cours = await memoire(pseudo, '&sous_bloc=eq.1.4', 20000);
      const demande = `Crée une nouvelle mise en situation BTS SP3S, compétence 1.4 (relation client et fidélisation), inspirée de tendances réelles et récentes du secteur sanitaire et social en France. Entreprise fictive, 4 annexes chiffrées cohérentes dont 2 avec graphique. Indique que les chiffres de l'entreprise sont fictifs. Réponds uniquement en ${FORMAT_CAS}
COURS :
${cours}`;
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${E.GEMINI_API_KEY}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: demande }] }], tools: [{ google_search: {} }] })
        });
        const d = await r.json();
        const c = d.candidates?.[0];
        const t = (c?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
        out = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
        const sources = (c.groundingMetadata?.groundingChunks || []).map(x => x.web && `${x.web.title} : ${x.web.uri}`).filter(Boolean).slice(0, 5);
        out.annexes = [...(out.annexes || []), { titre: sources.length ? 'Sources consultées' : 'Créé sans source internet', texte: sources.join('\n') }];
      } catch (e) {
        out = await ia(demande);
        out.annexes = [...(out.annexes || []), { titre: 'Recherche internet indisponible', texte: 'Ce cas a été créé sans recherche.' }];
      }

} else if (b.action === 'modifier_cours') {
      const id = Number(b.id);
      const c = (await base('cours?select=fiche&id=eq.' + id))[0];
      if (!c || !visible(c, pseudo) || (c.fiche.auteur !== pseudo && !admin)) return res.status(403).json({ erreur: 'Modification réservée au propriétaire' });
      const titre = String(b.titre || '').trim().slice(0, 180);
      const bloc = String(b.sous_bloc || '');
      if (!titre || !BLOCS_SP3S.includes(bloc) || !b.fiche || typeof b.fiche !== 'object') throw new Error('Titre, bloc ou contenu manquant');
      const fiche = { ...c.fiche, ...b.fiche, auteur: c.fiche.auteur, prive: c.fiche.prive, texte_source: c.fiche.texte_source, fichier_nom: c.fiche.fichier_nom };
      const maj = await base('cours?id=eq.' + id, 'PATCH', { titre, sous_bloc: bloc, fiche }, 'return=representation');
      if (!maj?.length) throw new Error('La base a refusé la modification (droit UPDATE sur la table cours)');

    } else if (b.action === 'modifier_ia') {
      out = { fiche: await ia(`Voici une fiche de révision en JSON. Applique uniquement la demande, recopie tout le reste à l'identique et garde la même structure. N'invente rien. Réponds avec la fiche complète en JSON.
DEMANDE : ${String(b.demande || '').slice(0, 2000)}
FICHE : ${JSON.stringify(b.fiche).slice(0, 60000)}`) };

    } else if (b.action === 'visibilite') {
      const table = b.doc ? 'bibliotheque_documents' : 'cours';
      const id = Number(b.id), prive = Boolean(b.prive);
      const x = (await base(`${table}?select=*&id=eq.${id}`))[0];
      const info = b.doc ? x : x?.fiche;
      if (!info || (!admin && info.auteur !== pseudo)) return res.status(403).json({ erreur: 'Réservé au propriétaire' });
      if (prive && !admin) return res.status(403).json({ erreur: 'Un partage public est définitif' });
      const maj = await base(`${table}?id=eq.${id}`, 'PATCH', b.doc ? { prive } : { fiche: { ...x.fiche, prive } }, 'return=representation');
      if (!maj?.length) throw new Error('La base a refusé la modification (droit UPDATE)');

    } else if (b.action === 'guide') {
      out = await ia(`Tu es un tuteur de BTS SP3S. Guide l'étudiant dans cet exercice UNE étape à la fois. Au début, annonce brièvement les étapes puis pose la première question. Ensuite, dis ce qui est juste ou faux dans sa réponse, corrige avec bienveillance, puis passe à la suite. Ne donne la solution d'une étape que s'il la demande. N'invente aucune donnée absente de l'énoncé. JSON : {"reponse":""}
MATIÈRE : ${String(b.matiere).slice(0, 40)}
PRÉCISIONS : ${String(b.info || '').slice(0, 1000)}
ÉNONCÉ : ${String(b.enonce).slice(0, 15000)}
ÉCHANGES : ${JSON.stringify((b.historique || []).slice(-12)).slice(0, 12000)}
MESSAGE : ${String(b.message || "Commençons l'exercice.").slice(0, 4000)}`);

    } else if (b.action === 'mise_web') {
      const cours = await memoire(pseudo, '&sous_bloc=eq.1.4', 20000);
      const demande = `Crée une nouvelle mise en situation BTS SP3S, compétence 1.4 (relation client et fidélisation), inspirée de tendances réelles et récentes du secteur sanitaire et social en France. Entreprise fictive, 4 annexes chiffrées cohérentes dont 2 avec graphique. Indique que les chiffres de l'entreprise sont fictifs. Réponds uniquement en ${FORMAT_CAS}
COURS :
${cours}`;
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${E.GEMINI_API_KEY}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: demande }] }], tools: [{ google_search: {} }] })
        });
        const d = await r.json();
        const c = d.candidates?.[0];
        const t = (c?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
        out = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
        const sources = (c.groundingMetadata?.groundingChunks || []).map(x => x.web && `${x.web.title} : ${x.web.uri}`).filter(Boolean).slice(0, 5);
        out.annexes = [...(out.annexes || []), { titre: sources.length ? 'Sources consultées' : 'Créé sans source internet', texte: sources.join('\n') }];
      } catch (e) {
        out = await ia(demande);
        out.annexes = [...(out.annexes || []), { titre: 'Recherche internet indisponible', texte: 'Ce cas a été créé sans recherche.' }];
      }
      
    } else if (b.action === 'supprimer') {
      const c = (await base('cours?select=fiche&id=eq.' + Number(b.id)))[0];
      const sien = c?.fiche?.prive && c.fiche.auteur === pseudo;
      if (!sien && !(admin && c && visible(c, pseudo))) return res.status(403).json({ erreur: 'Suppression réservée au propriétaire' });
      await base('cours?id=eq.' + Number(b.id), 'DELETE');

    } else if (b.action === 'ajouter') {
      const texteSource = String(b.texte).slice(0, 60000);
      const demande = String(b.consigne || '').slice(0, 2000);
      const anglais = b.sous_bloc === 'AN'
        ? "Ce cours est en anglais : écris les explications en français, mets dans \"notions\" le vocabulaire (terme en anglais, traduction et sens en français) et termine les chapitres par des questions d'oral probables en anglais."
        : '';
      const gen = await ia(`Tu es un professeur expert en BTS SP3S. À partir de ce cours uniquement (sans rien inventer), crée une fiche de révision complète et pédagogique en JSON :
{"introduction":"","chapitres":[{"titre":"","contenu":"4 à 6 phrases","points_cles":[""]}],"retenir":[""],"pieges":[""],"exemple_sp3s":"","notions":[{"terme":"","definition":""}],"qcm":[{"question":"","choix":["","","",""],"bonne":0,"explication":""}]}
3 à 5 chapitres, au moins 8 notions, 10 questions ("bonne" = index 0 à 3).
${anglais}
${demande ? "Ce que l'étudiant doit travailler (à respecter en priorité) : " + demande : ''}
COURS :
${texteSource}`);
      const fiche = { ...gen, fichier_nom: b.titre, texte_source: texteSource, consigne: demande, prive: Boolean(b.prive), auteur: pseudo };
      await base('cours', 'POST', { sous_bloc: b.sous_bloc, titre: b.titre, fiche });

    } else if (b.action === 'cas') {
      const bloc = Number(b.bloc) === 4 ? 4 : 3;
      const source = await memoire(pseudo, `&sous_bloc=like.${bloc}.*`);
      if (!source) throw new Error('Ajoute d’abord un cours dans ce bloc');
      out = await ia(`Crée un cas pratique d'entraînement niveau examen BTS SP3S, ${bloc === 3 ? 'bloc 3 (politique de la structure et territoire) avec une note argumentée à rédiger' : "bloc 4 (gestion), sous la forme d'un exercice de comptabilité avec des tableaux chiffrés en annexes et des calculs détaillés à effectuer"}. Appuie-toi sur les cours fournis. Les chiffres sont fictifs mais cohérents. 3 à 4 annexes dont au moins 2 avec un graphique.
${FORMAT_CAS}
COURS :
${source}`, 'gemini-3.5-flash');

    } else if (b.action === 'mise') {
      const source = await memoire(pseudo, '&sous_bloc=eq.1.4');
      if (!source) throw new Error('Ajoute d’abord un cours dans la compétence 1.4');
      out = await ia(`Crée une mise en situation professionnelle BTS SP3S, compétence 1.4 (relation client et fidélisation) : 45 minutes de préparation puis un oral de 10 minutes questions incluses. Entreprise fictive du secteur sanitaire ou social (par exemple aide à domicile), 4 annexes chiffrées et cohérentes dont au moins 2 avec un graphique. La consigne demande de présenter l'entreprise, d'analyser les annexes et de proposer des actions de relation client et de fidélisation justifiées par le cours.
${FORMAT_CAS}
COURS :
${source}`, 'gemini-3.5-flash');

    } else if (b.action === 'jury') {
      out = await ia(`Tu es jury de BTS SP3S. D'après ce sujet et les notes de l'étudiant, pose 4 questions d'oral courtes, de la plus simple à la plus exigeante. JSON : {"questions":[""]}
SUJET : ${JSON.stringify(b.sujet)}
NOTES : ${String(b.reponse).slice(0, 8000)}`);

    } else if (b.action === 'corriger') {
      out = await ia(`Corrige ce travail d'un étudiant de BTS SP3S avec bienveillance et exigence. N'invente aucune donnée absente du sujet. ${b.oral ? "Ce sont les notes d'un oral de 10 minutes : juge le plan, le contenu et la faisabilité dans le temps, pas l'expression orale que tu n'as pas entendue." : ''} JSON :
{"note_estimee":"ex : 14/20","reussi":[""],"manque":[""],"notions":[""],"structure":"conseils de méthode","modele":"corrigé type rédigé"}
SUJET : ${JSON.stringify(b.sujet)}
TRAVAIL : ${String(b.reponse).slice(0, 15000)}`, 'gemini-3.5-flash');

    } else if (b.action === 'chat') {
      const source = await memoire(pseudo, '', 30000);
      out = await ia(`Tu aides un étudiant de BTS SP3S. Réponds en français, clairement. Appuie-toi d'abord sur ses cours et référentiels importés. Cite le titre du document utilisé. Si les documents ne suffisent pas, utilise tes connaissances générales et signale-le. Tu n'as pas accès à internet : pour une date, un chiffre ou une loi récente, conseille de vérifier.
JSON : {"reponse":"","source":"cours | connaissances générales | les deux"}
COURS :
${source}
ÉCHANGES PRÉCÉDENTS : ${JSON.stringify((b.historique || []).slice(-6))}
QUESTION : ${String(b.question).slice(0, 2000)}`);
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ erreur: e.message });
  }
};

module.exports.config = { maxDuration: 60 };
