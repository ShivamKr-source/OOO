import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:web/web.dart' as web;

import 'config.dart';

class HostedSignIn {
  HostedSignIn({required this.issuer, required this.clientId});
  final String issuer;
  final String clientId;
  static const _pendingKey = 'field-atlas-pkce';

  Future<Map<String, dynamic>> _configuration() async {
    if (issuer.isEmpty) throw StateError('Configure the sign-in provider.');
    if (!localAuth && Uri.parse(issuer).scheme != 'https') {
      throw StateError('The sign-in provider must use HTTPS.');
    }
    final response = await http.get(
      Uri.parse('$issuer/.well-known/openid-configuration'),
    );
    if (response.statusCode != 200) {
      throw StateError('The sign-in provider is unavailable.');
    }
    final config = jsonDecode(response.body) as Map<String, dynamic>;
    if (config['issuer'] != issuer && !localAuth) {
      throw StateError('The sign-in provider returned an unexpected issuer.');
    }
    for (final name in ['authorization_endpoint', 'token_endpoint']) {
      final endpoint = Uri.parse(config[name] as String);
      if (endpoint.scheme != 'https' && !localAuth) {
        throw StateError('The sign-in provider must use HTTPS.');
      }
    }
    return config;
  }

  static String _encode(List<int> bytes) =>
      base64UrlEncode(bytes).replaceAll('=', '');

  String _secret() {
    final random = Random.secure();
    return _encode(List.generate(32, (_) => random.nextInt(256)));
  }

  String _redirect(Uri uri) => Uri(
    scheme: uri.scheme,
    host: uri.host,
    port: uri.hasPort ? uri.port : null,
    path: uri.path,
  ).toString();

  Future<String?> restore() async {
    final current = Uri.base;
    final query = current.queryParameters;
    if (!query.containsKey('code') && !query.containsKey('error')) return null;
    final redirect = _redirect(current);
    web.window.history.replaceState(null, '', redirect);
    final pending = web.window.sessionStorage.getItem(_pendingKey);
    web.window.sessionStorage.removeItem(_pendingKey);
    if (pending == null) throw StateError('Start sign-in again.');
    final transaction = jsonDecode(pending) as Map<String, dynamic>;
    if (query['state'] != transaction['state']) {
      throw StateError('The sign-in response did not match this request.');
    }
    if (query['code'] == null) throw StateError('Sign-in was not completed.');
    final config = await _configuration();
    final response = await http.post(
      Uri.parse(config['token_endpoint'] as String),
      body: {
        'grant_type': 'authorization_code',
        'client_id': clientId,
        'code': query['code']!,
        'redirect_uri': transaction['redirect'] as String,
        'code_verifier': transaction['verifier'] as String,
      },
    );
    if (response.statusCode != 200) {
      throw StateError('The sign-in code could not be redeemed.');
    }
    return (jsonDecode(response.body) as Map<String, dynamic>)['access_token']
        as String;
  }

  Future<String?> signIn() async {
    final config = await _configuration();
    final verifier = _secret();
    final state = _secret();
    final redirect = _redirect(Uri.base);
    web.window.sessionStorage.setItem(
      _pendingKey,
      jsonEncode({'verifier': verifier, 'state': state, 'redirect': redirect}),
    );
    final endpoint = Uri.parse(config['authorization_endpoint'] as String);
    web.window.location.assign(
      endpoint
          .replace(
            queryParameters: {
              'client_id': clientId,
              'response_type': 'code',
              'redirect_uri': redirect,
              'scope': 'openid profile',
              'state': state,
              'code_challenge': _encode(
                sha256.convert(ascii.encode(verifier)).bytes,
              ),
              'code_challenge_method': 'S256',
              'prompt': localAuth ? 'login' : 'select_account',
            },
          )
          .toString(),
    );
    return null;
  }
}
