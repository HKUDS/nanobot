import NanobotDesign
import SwiftUI

/// First run and sign-out: the gateway address and WebUI password.
struct ConnectView: View {
    private enum Field { case address, password }

    let app: AppStore
    @State private var address: String
    @State private var password = ""
    @FocusState private var focus: Field?

    init(app: AppStore) {
        self.app = app
        _address = State(initialValue: app.lastAddress)
    }

    var body: some View {
        ZStack {
            WarmBackdrop()
            ScrollView {
                VStack(spacing: 32) {
                    hero
                    form
                    Text("Use the address and password of your nanobot WebUI. With Tailscale, that's your computer's MagicDNS name.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 12)
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 56)
                .frame(maxWidth: 440)
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
    }

    private var hero: some View {
        VStack(spacing: 18) {
            BrandMark()
                .frame(width: 84, height: 84)
                .padding(26)
                .glassEffect(.regular, in: .circle)
                .shadow(color: Palette.brand.opacity(0.25), radius: 24, y: 10)
            VStack(spacing: 6) {
                Text("nanobot")
                    .font(.system(size: 42, weight: .bold, design: .rounded))
                    .tracking(-0.5)
                Text("Your agent, wherever you are.")
                    .font(.title3)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.top, 24)
    }

    private var form: some View {
        VStack(spacing: 16) {
            VStack(spacing: 0) {
                field(icon: "network") {
                    TextField("Gateway address", text: $address)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .address)
                        .submitLabel(.next)
                        .onSubmit { focus = .password }
                }
                Rectangle().fill(.separator).frame(height: 0.5).padding(.leading, 48)
                field(icon: "key.horizontal") {
                    SecureField("Password", text: $password)
                        .textContentType(.password)
                        .focused($focus, equals: .password)
                        .submitLabel(.go)
                        .onSubmit(connect)
                }
            }
            .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))

            if let error = app.signInError {
                Label(error, systemImage: "exclamationmark.circle.fill")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Palette.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 6)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }

            Button(action: connect) {
                HStack(spacing: 10) {
                    if app.isSigningIn { ProgressView().tint(.white) }
                    Text(app.isSigningIn ? "Connecting…" : "Connect")
                }
                .font(.headline)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(app.isSigningIn || address.isEmpty || password.isEmpty)
        }
        .animation(.snappy, value: app.signInError)
        .sensoryFeedback(.error, trigger: app.signInError) { _, now in now != nil }
    }

    private func field<Content: View>(icon: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 14) {
            Image(systemName: icon)
                .font(.body.weight(.medium))
                .foregroundStyle(Palette.brandDeep)
                .frame(width: 22)
            content()
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 54)
    }

    private func connect() {
        focus = nil
        Task { await app.signIn(address: address, password: password) }
    }
}
