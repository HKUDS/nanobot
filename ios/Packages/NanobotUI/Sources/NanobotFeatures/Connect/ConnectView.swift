import NanobotDesign
import SwiftUI

/// First run and sign-out: scan the gateway's code, or type its address and WebUI password.
struct ConnectView: View {
    private enum Field { case address, password }

    let app: AppStore
    @State private var address: String
    @State private var password = ""
    @State private var showsForm = false
    @State private var isScanning = false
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
                    VStack(spacing: 16) {
                        scan
                        if let error = app.signInError { problem(error) }
                        if app.awaitsApproval {
                            minor("Cancel", action: app.cancelPairing)
                        } else if showsForm {
                            form.transition(.opacity.combined(with: .move(edge: .top)))
                        } else {
                            minor("Use address and password") { showsForm = true }
                        }
                        if !app.isSigningIn { minor("Try the demo", action: app.startDemo) }
                    }
                    .animation(.snappy, value: app.signInError)
                    .animation(.snappy, value: showsForm)
                    .sensoryFeedback(.error, trigger: app.signInError) { _, now in now != nil }
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 56)
                .frame(maxWidth: 440)
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
        .sheet(isPresented: $isScanning) {
            PairingScanner { invitation in Task { await app.pair(with: invitation) } }
        }
    }

    private func minor(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.secondary)
            .frame(minHeight: 44)
            .contentShape(.rect)
            .buttonStyle(.plain)
    }

    /// Not a sign-in with the form's password, which has its own button.
    private var isPairing: Bool { app.awaitsApproval || app.isSigningIn && !showsForm }

    private var scan: some View {
        VStack(spacing: 12) {
            Button {
                focus = nil
                app.signInError = nil
                isScanning = true
            } label: {
                HStack(spacing: 10) {
                    if isPairing { ProgressView().tint(Palette.canvas) } else { Image(systemName: "qrcode.viewfinder") }
                    Text(app.awaitsApproval ? "Waiting for approval…" : isPairing ? "Connecting…" : "Scan QR Code")
                }
                .font(.headline)
                // The button is ink, which is light at night, where its own label would stay white.
                .foregroundStyle(Palette.canvas)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(app.isSigningIn)
            Text(
                app.awaitsApproval
                    ? AppStore.approvalHint
                    : "In the WebUI on your computer, open Settings\u{a0}›\u{a0}Devices and choose Connect\u{a0}phone.")
                .font(app.awaitsApproval ? .subheadline : .footnote)
                .foregroundStyle(app.awaitsApproval ? AnyShapeStyle(Palette.ink) : AnyShapeStyle(.secondary))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)
        }
    }

    private func problem(_ text: String) -> some View {
        Label(text, systemImage: "exclamationmark.circle.fill")
            .font(.footnote.weight(.medium))
            .foregroundStyle(Palette.danger)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 6)
            .transition(.opacity.combined(with: .move(edge: .top)))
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

            Button(action: connect) {
                HStack(spacing: 10) {
                    if app.isSigningIn { ProgressView() }
                    Text(app.isSigningIn ? "Connecting…" : "Connect")
                }
                .font(.headline)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
            .buttonStyle(.glass)
            .controlSize(.large)
            .disabled(app.isSigningIn || address.isEmpty || password.isEmpty)

            Text("The address and password of your WebUI. With Tailscale, that's your computer's MagicDNS name.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)
        }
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
