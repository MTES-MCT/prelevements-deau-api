import process from 'node:process'
import test from 'ava'
import nodemailer from 'nodemailer'
import {getMagicLinkBaseUrl, renderMagicLinkEmail} from '../email-templates.js'

const user = {
  prenom: 'Camille',
  nom: 'Test',
  structure: 'Structure de test',
  roles: [
    {territoire: '974', role: 'editor'},
    {territoire: '975', role: 'reader'}
  ]
}

test('sans prefixUrl, le lien utilise l’URL configurée sur le serveur', t => {
  t.is(getMagicLinkBaseUrl(), process.env.API_URL || 'http://localhost:5000')
})

test('le front local reçoit une origine normalisée', t => {
  t.is(getMagicLinkBaseUrl('http://localhost:3000'), 'http://localhost:3000')
  t.is(getMagicLinkBaseUrl('http://localhost:65535/'), 'http://localhost:65535')
  t.is(getMagicLinkBaseUrl('http://localhost:80'), 'http://localhost')
})

test('un prefixUrl autre qu’une origine locale avec port est refusé', t => {
  for (const prefixUrl of [
    'https://example.test',
    'http://localhost.example.test:3000',
    'https://localhost:3000',
    'http://localhost',
    'http://localhost:0',
    'http://localhost:65536',
    'http://localhost:3000/path',
    'http://localhost:3000?foo=1',
    'http://localhost:3000/#section',
    '',
    null,
    3000,
    ['http://localhost:3000']
  ]) {
    const error = t.throws(() => getMagicLinkBaseUrl(prefixUrl))
    t.is(error.status, 400)
  }
})

test('le rendu du mail conserve un lien et le rôle pour chaque territoire', async t => {
  const html = await renderMagicLinkEmail(user, 'test-token', 'https://api.example.test')

  t.is(typeof html, 'string')
  t.regex(html, /<!doctype html>/iv)
  t.false(html.includes('<mjml'))
  t.true(html.includes('Bonjour Camille Test'))
  t.true(html.includes('Structure de test'))
  t.true(html.includes('15 minutes'))
  for (const {territoire, role} of user.roles) {
    t.true(html.includes(`href="https://api.example.test/auth/verify/test-token?territoire=${territoire}"`))
    t.true(html.includes(`${territoire} (${role === 'editor' ? 'Éditeur' : 'Lecteur'})`))
  }
})

test('le mail accepte une structure non renseignée', async t => {
  const html = await renderMagicLinkEmail({...user, structure: undefined}, 'test-token', 'https://api.example.test')
  t.true(html.includes('Structure : Non renseignée'))
})

test('Nodemailer construit le message HTML sans connexion SMTP', async t => {
  const html = await renderMagicLinkEmail(user, 'test-token', 'https://api.example.test')
  const transport = nodemailer.createTransport({jsonTransport: true})
  const info = await transport.sendMail({
    from: 'service@example.test',
    to: 'camille@example.test',
    subject: 'Connexion à Prélèvements d’eau',
    html
  })
  const message = JSON.parse(info.message)

  t.is(message.html, html)
  t.is(message.subject, 'Connexion à Prélèvements d’eau')
  t.deepEqual(message.to, [{address: 'camille@example.test', name: ''}])
})
